/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import { MapData } from '../types.ts';

export interface TerrainObstacle {
  id: number;
  x: number;
  z: number;
  shape: 'circle' | 'box';
  radius: number;
  halfW?: number;
  halfD?: number;
  rotationY?: number;
  height: number;
  type: 'rock' | 'ruin' | 'tree' | 'building';
  knockedDown?: boolean;
  fallAngle?: number;
  fallDirX?: number;
  fallDirZ?: number;
  instanceIdx?: number;
  baseY?: number;
  scale?: number;
  baseRotY?: number;
}

export interface ConcealmentBush {
  x: number;
  z: number;
  radius: number;
}

export interface TacticalPoint {
  x: number;
  z: number;
  lane: 'left' | 'center' | 'right';
}

export interface TeamTacticalPoints {
  brawlSpots: TacticalPoint[];
  sniperSpots: TacticalPoint[];
  scoutSpots: TacticalPoint[];
  artyNests: TacticalPoint[];
}

function pseudoNoise(x: number, z: number): number {
  return (
    Math.sin(x * 0.008 + 1.2) * Math.cos(z * 0.008 - 0.7) * 14 +
    Math.sin(x * 0.018 - 2.1) * Math.sin(z * 0.015 + 1.8) * 6 +
    Math.cos(x * 0.04 + z * 0.03) * 2.4
  );
}

function createSeededRandom(seedStr: string): () => number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < seedStr.length; i++) {
    h ^= seedStr.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export class BattleTerrain {
  public mapData: MapData;
  public terrainMesh!: THREE.Mesh;
  public coverObstacles: TerrainObstacle[] = [];
  public bushes: ConcealmentBush[] = [];
  public propGroup: THREE.Group = new THREE.Group();
  public greenFlagGroup: THREE.Group = new THREE.Group();
  public redFlagGroup: THREE.Group = new THREE.Group();

  private baseGreenPos: { x: number; z: number; radius: number };
  private baseRedPos: { x: number; z: number; radius: number };

  private sniperBushesGreen: TacticalPoint[] = [];
  private sniperBushesRed: TacticalPoint[] = [];
  private brawlPointsGreen: TacticalPoint[] = [];
  private brawlPointsRed: TacticalPoint[] = [];
  private scoutPointsGreen: TacticalPoint[] = [];
  private scoutPointsRed: TacticalPoint[] = [];
  private artyNestsGreen: TacticalPoint[] = [];
  private artyNestsRed: TacticalPoint[] = [];

  private treeTrunkInstanced: THREE.InstancedMesh | null = null;
  private treeFoliage1Instanced: THREE.InstancedMesh | null = null;
  private treeFoliage2Instanced: THREE.InstancedMesh | null = null;
  private treeUpdateDirty: boolean = false;
  private readonly _dummy = new THREE.Object3D();
  private readonly _pivotQuat = new THREE.Quaternion();
  private readonly _fallAxis = new THREE.Vector3();
  private readonly _fallQuat = new THREE.Quaternion();

  constructor(mapData: MapData) {
    this.mapData = mapData;
    this.baseGreenPos = mapData.greenBase;
    this.baseRedPos = mapData.redBase;
    this.computeTacticalNetwork();
  }

  private computeTacticalNetwork() {
    const g = this.baseGreenPos;
    const r = this.baseRedPos;
    const dirX = r.x - g.x;
    const dirZ = r.z - g.z;
    const len = Math.hypot(dirX, dirZ) || 1;
    const fx = dirX / len;
    const fz = dirZ / len;
    // Perpendicular unit vector (left flank +perp, right flank -perp)
    const lx = -fz;
    const lz = fx;

    // 1. Sniper Bushes (elevated overwatch ~32% and ~68% across the map on flanks & mid-ridge)
    this.sniperBushesGreen = [
      { x: g.x + fx * 175 + lx * 145, z: g.z + fz * 175 + lz * 145, lane: 'left' },
      { x: g.x + fx * 220 + lx * 70, z: g.z + fz * 220 + lz * 70, lane: 'center' },
      { x: g.x + fx * 185 - lx * 155, z: g.z + fz * 185 - lz * 155, lane: 'right' },
      { x: g.x + fx * 140 - lx * 60, z: g.z + fz * 140 - lz * 60, lane: 'center' },
    ];
    this.sniperBushesRed = [
      { x: r.x - fx * 175 + lx * 155, z: r.z - fz * 175 + lz * 155, lane: 'left' },
      { x: r.x - fx * 220 - lx * 70, z: r.z - fz * 220 - lz * 70, lane: 'center' },
      { x: r.x - fx * 185 - lx * 145, z: r.z - fz * 185 - lz * 145, lane: 'right' },
      { x: r.x - fx * 140 + lx * 60, z: r.z - fz * 140 + lz * 60, lane: 'center' },
    ];

    // 2. Hard-cover Brawl Engagement Zones (around central town, bunkers, flank rocks)
    this.brawlPointsGreen = [
      { x: lx * 155 - fx * 35, z: lz * 155 - fz * 35, lane: 'left' },
      { x: lx * 28 - fx * 55, z: lz * 28 - fz * 55, lane: 'center' },
      { x: -lx * 155 - fx * 35, z: -lz * 155 - fz * 35, lane: 'right' },
    ];
    this.brawlPointsRed = [
      { x: lx * 155 + fx * 35, z: lz * 155 + fz * 35, lane: 'left' },
      { x: -lx * 28 + fx * 55, z: -lz * 28 + fz * 55, lane: 'center' },
      { x: -lx * 155 + fx * 35, z: -lz * 155 + fz * 35, lane: 'right' },
    ];

    // 3. Forward Scout Positions (near midfield ridge & flank bushes for early spotting!)
    this.scoutPointsGreen = [
      { x: lx * 105 - fx * 20, z: lz * 105 - fz * 20, lane: 'left' },
      { x: lx * 12 + fx * 10, z: lz * 12 + fz * 10, lane: 'center' },
      { x: -lx * 110 - fx * 20, z: -lz * 110 - fz * 20, lane: 'right' },
    ];
    this.scoutPointsRed = [
      { x: lx * 110 + fx * 20, z: lz * 110 + fz * 20, lane: 'left' },
      { x: -lx * 12 - fx * 10, z: -lz * 12 - fz * 10, lane: 'center' },
      { x: -lx * 105 + fx * 20, z: -lz * 105 + fz * 20, lane: 'right' },
    ];

    // 4. SPG Artillery Nests (safe rear corners behind base line)
    this.artyNestsGreen = [
      { x: g.x - fx * 55 + lx * 115, z: g.z - fz * 55 + lz * 115, lane: 'left' },
      { x: g.x - fx * 60 - lx * 115, z: g.z - fz * 60 - lz * 115, lane: 'right' },
    ];
    this.artyNestsRed = [
      { x: r.x + fx * 55 + lx * 115, z: r.z + fz * 55 + lz * 115, lane: 'left' },
      { x: r.x + fx * 60 - lx * 115, z: r.z + fz * 60 - lz * 115, lane: 'right' },
    ];
  }

  public getTacticalPoints(team: 'green' | 'red'): TeamTacticalPoints {
    if (team === 'green') {
      return {
        brawlSpots: this.brawlPointsGreen,
        sniperSpots: this.sniperBushesGreen,
        scoutSpots: this.scoutPointsGreen,
        artyNests: this.artyNestsGreen,
      };
    }
    return {
      brawlSpots: this.brawlPointsRed,
      sniperSpots: this.sniperBushesRed,
      scoutSpots: this.scoutPointsRed,
      artyNests: this.artyNestsRed,
    };
  }

  // Exact elevation calculation at any world coordinate (x, z)
  getHeight(x: number, z: number): number {
    const halfSize = this.mapData.size * 0.5;

    // Natural perimeter mountain ridge bounds
    const edgeDist = Math.max(Math.abs(x), Math.abs(z));
    let edgeCliffs = 0;
    if (edgeDist > halfSize - 90) {
      const t = (edgeDist - (halfSize - 90)) / 90;
      edgeCliffs = Math.pow(t, 2) * 52;
    }

    // Flatten bases & central town plaza so buildings sit flush and bases are stable
    const distGreen = Math.hypot(x - this.baseGreenPos.x, z - this.baseGreenPos.z);
    const distRed = Math.hypot(x - this.baseRedPos.x, z - this.baseRedPos.z);
    const distCenter = Math.hypot(x, z);

    let baseFlatten = 1.0;
    if (distGreen < 85) {
      baseFlatten = Math.min(baseFlatten, Math.max(0, (distGreen - 40) / 45));
    }
    if (distRed < 85) {
      baseFlatten = Math.min(baseFlatten, Math.max(0, (distRed - 40) / 45));
    }
    // Gentle flat plateau in center (~95m radius) so town buildings/warehouses never float awkwardly
    const centerFlat = distCenter < 105 ? Math.max(0.18, (distCenter - 55) / 50) : 1.0;

    let rawHeight = 0;
    if (this.mapData.biome === 'valley') {
      const flankRidges = Math.sin(x * 0.0085 - z * 0.004) * 11;
      const bowl = Math.cos(z * 0.007 + x * 0.003) * 8;
      rawHeight = (pseudoNoise(x, z) * 0.72 + flankRidges + bowl) * baseFlatten * centerFlat;
    } else if (this.mapData.biome === 'steppe') {
      const sniperRidge = Math.exp(-Math.pow((x - 160) * 0.009, 2)) * 9 + Math.exp(-Math.pow((x + 160) * 0.009, 2)) * 9;
      const midSlope = Math.exp(-Math.pow(z * 0.008, 2)) * 5;
      rawHeight = (pseudoNoise(x * 0.65, z * 0.65) * 0.55 + sniperRidge + midSlope) * baseFlatten * centerFlat;
    } else {
      const dunes = (Math.sin(x * 0.013 + z * 0.009) + Math.cos(x * 0.008 - z * 0.014)) * 9.5;
      rawHeight = (pseudoNoise(x, z) * 0.62 + dunes) * baseFlatten * centerFlat;
    }

    return rawHeight + edgeCliffs;
  }

  getNormal(x: number, z: number, out: THREE.Vector3 = new THREE.Vector3()): THREE.Vector3 {
    const eps = 0.8;
    const hL = this.getHeight(x - eps, z);
    const hR = this.getHeight(x + eps, z);
    const hD = this.getHeight(x, z - eps);
    const hU = this.getHeight(x, z + eps);

    out.set(hL - hR, 2 * eps, hD - hU).normalize();
    return out;
  }

  build(scene: THREE.Scene, renderer: THREE.WebGLRenderer) {
    const size = this.mapData.size;
    const visualSize = size + 300;
    const segments = 148;
    const geometry = new THREE.PlaneGeometry(visualSize, visualSize, segments, segments);
    geometry.rotateX(-Math.PI / 2);

    const posAttr = geometry.attributes.position;
    for (let i = 0; i < posAttr.count; i++) {
      const x = posAttr.getX(i);
      const z = posAttr.getZ(i);
      posAttr.setY(i, this.getHeight(x, z));
    }
    geometry.computeVertexNormals();

    // Procedural terrain texture with subtle dirt road tracks connecting bases
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 512;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = this.mapData.biome === 'desert' ? '#a58656' : '#435835';
    ctx.fillRect(0, 0, 512, 512);

    const rng = createSeededRandom(this.mapData.id + '_tex');
    for (let i = 0; i < 4200; i++) {
      const rx = rng() * 512;
      const ry = rng() * 512;
      const rad = 2 + rng() * 8;
      ctx.fillStyle =
        this.mapData.biome === 'desert'
          ? rng() > 0.5
            ? '#b8996b'
            : '#8c6f44'
          : rng() > 0.5
          ? '#344727'
          : '#5a7045';
      ctx.beginPath();
      ctx.arc(rx, ry, rad, 0, Math.PI * 2);
      ctx.fill();
    }

    const terrainTexture = new THREE.CanvasTexture(canvas);
    terrainTexture.wrapS = THREE.RepeatWrapping;
    terrainTexture.wrapT = THREE.RepeatWrapping;
    terrainTexture.repeat.set(36, 36);
    terrainTexture.colorSpace = THREE.SRGBColorSpace;
    terrainTexture.anisotropy = renderer.capabilities.getMaxAnisotropy();

    const terrainMat = new THREE.MeshStandardMaterial({
      map: terrainTexture,
      roughness: 0.92,
      metalness: 0.04,
      flatShading: false,
    });

    this.terrainMesh = new THREE.Mesh(geometry, terrainMat);
    this.terrainMesh.receiveShadow = true;
    scene.add(this.terrainMesh);

    this.buildBaseRing(scene, this.baseGreenPos, 0x22c55e, true);
    this.buildBaseRing(scene, this.baseRedPos, 0xef4444, false);
    this.populateProps(scene);
  }

  private buildBaseRing(
    scene: THREE.Scene,
    base: { x: number; z: number; radius: number },
    colorHex: number,
    isGreen: boolean
  ) {
    const group = isGreen ? this.greenFlagGroup : this.redFlagGroup;
    group.position.set(base.x, this.getHeight(base.x, base.z), base.z);

    const ringGeo = new THREE.RingGeometry(base.radius - 1.2, base.radius + 0.8, 64);
    ringGeo.rotateX(-Math.PI / 2);
    const ringMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      side: THREE.DoubleSide,
      transparent: true,
      opacity: 0.65,
      polygonOffset: true,
      polygonOffsetFactor: -1,
    });
    const ringMesh = new THREE.Mesh(ringGeo, ringMat);
    ringMesh.position.y = 0.2;
    group.add(ringMesh);

    const diskGeo = new THREE.CircleGeometry(base.radius - 1.2, 48);
    diskGeo.rotateX(-Math.PI / 2);
    const diskMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.12,
      depthWrite: false,
    });
    const diskMesh = new THREE.Mesh(diskGeo, diskMat);
    diskMesh.position.y = 0.14;
    group.add(diskMesh);

    const poleGeo = new THREE.CylinderGeometry(0.2, 0.3, 14, 12);
    poleGeo.translate(0, 7, 0);
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x334155, metalness: 0.8, roughness: 0.3 });
    const poleMesh = new THREE.Mesh(poleGeo, poleMat);
    poleMesh.castShadow = true;
    group.add(poleMesh);

    const flagGeo = new THREE.PlaneGeometry(5.0, 3.2, 12, 8);
    flagGeo.translate(2.5, 12, 0);
    const flagMat = new THREE.MeshStandardMaterial({
      color: colorHex,
      side: THREE.DoubleSide,
      roughness: 0.6,
    });
    const flagMesh = new THREE.Mesh(flagGeo, flagMat);
    flagMesh.name = 'teamFlag';
    group.add(flagMesh);

    const beaconGeo = new THREE.CylinderGeometry(1.2, 1.2, 80, 16, 1, true);
    beaconGeo.translate(0, 40, 0);
    const beaconMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.18,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const beaconMesh = new THREE.Mesh(beaconGeo, beaconMat);
    group.add(beaconMesh);

    scene.add(group);
  }

  private populateProps(scene: THREE.Scene) {
    const rng = createSeededRandom(this.mapData.id + '_v2_props');
    let nextObsId = 1;
    const dummy = this._dummy;

    const isNearBase = (x: number, z: number, minD = 58) =>
      Math.hypot(x - this.baseGreenPos.x, z - this.baseGreenPos.z) < minD ||
      Math.hypot(x - this.baseRedPos.x, z - this.baseRedPos.z) < minD;

    const isNearSniperSpot = (x: number, z: number, minD = 16) => {
      for (const s of [...this.sniperBushesGreen, ...this.sniperBushesRed]) {
        if (Math.hypot(x - s.x, z - s.z) < minD) return true;
      }
      return false;
    };

    // ---------------------------------------------------------
    // 1. REAL 3D BUILDINGS: Village Houses, Hangars & Bunkers
    // ---------------------------------------------------------
    const isDesert = this.mapData.biome === 'desert';

    // 1A. Village / Town Houses (Walls + Pitched Roofs)
    const houseSpec: Array<{ x: number; z: number; rot: number; w: number; h: number; d: number }> = [
      // Central Town Compound (spaced so lanes allow maneuvering & hull-down peeking!)
      { x: -34, z: -24, rot: 0.25, w: 11, h: 6.2, d: 8.5 },
      { x: 32, z: 22, rot: -0.35, w: 11.5, h: 6.5, d: 9 },
      { x: -28, z: 36, rot: 1.35, w: 10, h: 5.8, d: 8 },
      { x: 36, z: -34, rot: 1.75, w: 10.5, h: 6.0, d: 8.5 },
      { x: 4, z: -48, rot: 0.08, w: 12, h: 6.4, d: 8.5 },
      { x: -6, z: 50, rot: 0.12, w: 12, h: 6.4, d: 8.5 },
      // Outer Flank Outposts
      { x: -165, z: 42, rot: 0.6, w: 10.5, h: 6.0, d: 8.5 },
      { x: 165, z: -42, rot: -0.6, w: 10.5, h: 6.0, d: 8.5 },
      { x: -120, z: -150, rot: 1.1, w: 11, h: 6.2, d: 8.5 },
      { x: 120, z: 150, rot: -1.1, w: 11, h: 6.2, d: 8.5 },
      { x: -185, z: -95, rot: 0.4, w: 9.5, h: 5.6, d: 8 },
      { x: 185, z: 95, rot: -0.4, w: 9.5, h: 5.6, d: 8 },
    ];

    const houseWallGeo = new THREE.BoxGeometry(1, 1, 1);
    const houseWallMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0xcab08a : 0xb4afa3,
      roughness: 0.9,
      metalness: 0.04,
    });
    const houseRoofGeo = new THREE.ConeGeometry(Math.SQRT1_2 * 1.08, 1, 4);
    houseRoofGeo.rotateY(Math.PI / 4);
    const houseRoofMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0x8b6747 : 0x7c3626,
      roughness: 0.85,
      metalness: 0.06,
    });

    const houseWalls = new THREE.InstancedMesh(houseWallGeo, houseWallMat, houseSpec.length);
    const houseRoofs = new THREE.InstancedMesh(houseRoofGeo, houseRoofMat, houseSpec.length);
    houseWalls.castShadow = true;
    houseWalls.receiveShadow = true;
    houseRoofs.castShadow = true;
    houseRoofs.receiveShadow = true;

    let houseCount = 0;
    for (const hs of houseSpec) {
      if (isNearBase(hs.x, hs.z, 68) || isNearSniperSpot(hs.x, hs.z, 18)) continue;
      const groundY = this.getHeight(hs.x, hs.z);
      // Embed bottom slightly into slope so zero floating corners
      dummy.position.set(hs.x, groundY + hs.h * 0.5 - 0.6, hs.z);
      dummy.rotation.set(0, hs.rot, 0);
      dummy.scale.set(hs.w, hs.h + 1.2, hs.d);
      dummy.updateMatrix();
      houseWalls.setMatrixAt(houseCount, dummy.matrix);

      const wallTint = new THREE.Color(isDesert ? 0xcab08a : 0xb4afa3).offsetHSL(
        0,
        0,
        (rng() - 0.5) * 0.1
      );
      houseWalls.setColorAt(houseCount, wallTint);

      const roofH = 2.8;
      dummy.position.set(hs.x, groundY + hs.h + roofH * 0.5 - 0.05, hs.z);
      dummy.rotation.set(0, hs.rot, 0);
      dummy.scale.set(hs.w, roofH, hs.d);
      dummy.updateMatrix();
      houseRoofs.setMatrixAt(houseCount, dummy.matrix);

      this.coverObstacles.push({
        id: nextObsId++,
        x: hs.x,
        z: hs.z,
        shape: 'box',
        radius: Math.hypot(hs.w, hs.d) * 0.5,
        halfW: hs.w * 0.5,
        halfD: hs.d * 0.5,
        rotationY: hs.rot,
        height: hs.h + roofH,
        type: 'building',
      });
      houseCount++;
    }
    houseWalls.count = houseCount;
    houseRoofs.count = houseCount;
    houseWalls.instanceMatrix.needsUpdate = true;
    houseRoofs.instanceMatrix.needsUpdate = true;
    if (houseWalls.instanceColor) houseWalls.instanceColor.needsUpdate = true;
    houseWalls.computeBoundingSphere();
    houseRoofs.computeBoundingSphere();
    this.propGroup.add(houseWalls, houseRoofs);

    // 1B. Industrial Warehouses / Armored Hangars
    const hangarSpec: Array<{ x: number; z: number; rot: number; w: number; h: number; d: number }> = [
      { x: 0, z: 0, rot: 0.45, w: 14, h: 7.4, d: 24 },
      { x: -82, z: 18, rot: -0.25, w: 12, h: 6.8, d: 20 },
      { x: 82, z: -18, rot: -0.25, w: 12, h: 6.8, d: 20 },
      { x: -145, z: 135, rot: 0.85, w: 11, h: 6.4, d: 18 },
      { x: 145, z: -135, rot: 0.85, w: 11, h: 6.4, d: 18 },
    ];
    const hangarBodyGeo = new THREE.BoxGeometry(1, 1, 1);
    const hangarMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0x7c705f : 0x525d69,
      roughness: 0.72,
      metalness: 0.32,
    });
    const hangarRoofGeo = new THREE.CylinderGeometry(0.5, 0.5, 1, 12, 1, false, 0, Math.PI);
    hangarRoofGeo.rotateZ(Math.PI / 2);
    hangarRoofGeo.rotateY(Math.PI / 2);
    const hangarRoofMat = new THREE.MeshStandardMaterial({
      color: 0x3b424c,
      roughness: 0.58,
      metalness: 0.48,
    });

    const hangarBodies = new THREE.InstancedMesh(hangarBodyGeo, hangarMat, hangarSpec.length);
    const hangarRoofs = new THREE.InstancedMesh(hangarRoofGeo, hangarRoofMat, hangarSpec.length);
    hangarBodies.castShadow = true;
    hangarBodies.receiveShadow = true;
    hangarRoofs.castShadow = true;

    let hangarCount = 0;
    for (const hg of hangarSpec) {
      if (isNearBase(hg.x, hg.z, 68)) continue;
      const gy = this.getHeight(hg.x, hg.z);
      dummy.position.set(hg.x, gy + hg.h * 0.5 - 0.6, hg.z);
      dummy.rotation.set(0, hg.rot, 0);
      dummy.scale.set(hg.w, hg.h + 1.2, hg.d);
      dummy.updateMatrix();
      hangarBodies.setMatrixAt(hangarCount, dummy.matrix);

      dummy.position.set(hg.x, gy + hg.h - 0.1, hg.z);
      dummy.rotation.set(0, hg.rot, 0);
      dummy.scale.set(hg.w, 3.2, hg.d);
      dummy.updateMatrix();
      hangarRoofs.setMatrixAt(hangarCount, dummy.matrix);

      this.coverObstacles.push({
        id: nextObsId++,
        x: hg.x,
        z: hg.z,
        shape: 'box',
        radius: Math.hypot(hg.w, hg.d) * 0.5,
        halfW: hg.w * 0.5,
        halfD: hg.d * 0.5,
        rotationY: hg.rot,
        height: hg.h + 2.2,
        type: 'building',
      });
      hangarCount++;
    }
    hangarBodies.count = hangarCount;
    hangarRoofs.count = hangarCount;
    hangarBodies.instanceMatrix.needsUpdate = true;
    hangarRoofs.instanceMatrix.needsUpdate = true;
    hangarBodies.computeBoundingSphere();
    hangarRoofs.computeBoundingSphere();
    this.propGroup.add(hangarBodies, hangarRoofs);

    // 1C. Concrete Pillboxes / Hull-Down Defense Walls at Tactical Brawl Zones
    const wallW = 11;
    const wallH = 3.2;
    const wallD = 2.6;
    const wallGeo = new THREE.BoxGeometry(wallW, wallH, wallD);
    const ruinMat = new THREE.MeshStandardMaterial({
      color: 0x4b5563,
      roughness: 0.9,
      metalness: 0.1,
    });
    const bunkerOffsets = [
      ...this.brawlPointsGreen,
      ...this.brawlPointsRed,
      { x: -65, z: -72, lane: 'center' as const },
      { x: 65, z: 72, lane: 'center' as const },
      { x: -210, z: -20, lane: 'left' as const },
      { x: 210, z: 20, lane: 'right' as const },
      { x: -115, z: 185, lane: 'right' as const },
      { x: 115, z: -185, lane: 'left' as const },
    ];
    const ruinInstanced = new THREE.InstancedMesh(wallGeo, ruinMat, bunkerOffsets.length);
    ruinInstanced.castShadow = true;
    ruinInstanced.receiveShadow = true;

    let ruinCount = 0;
    for (const bp of bunkerOffsets) {
      const rx = bp.x + (rng() - 0.5) * 14;
      const rz = bp.z + (rng() - 0.5) * 14;
      if (isNearBase(rx, rz, 60) || isNearSniperSpot(rx, rz, 14)) continue;

      const ry = this.getHeight(rx, rz);
      const rot = Math.atan2(this.baseRedPos.x - this.baseGreenPos.x, this.baseRedPos.z - this.baseGreenPos.z) + (rng() - 0.5) * 0.5;
      dummy.position.set(rx, ry + wallH * 0.42, rz);
      dummy.rotation.set(0, rot, 0);
      dummy.scale.set(1, 1, 1);
      dummy.updateMatrix();
      ruinInstanced.setMatrixAt(ruinCount, dummy.matrix);

      this.coverObstacles.push({
        id: nextObsId++,
        x: rx,
        z: rz,
        shape: 'box',
        radius: 6.0,
        halfW: wallW * 0.5,
        halfD: wallD * 0.5,
        rotationY: rot,
        height: wallH,
        type: 'ruin',
      });
      ruinCount++;
    }
    ruinInstanced.count = ruinCount;
    ruinInstanced.instanceMatrix.needsUpdate = true;
    ruinInstanced.computeBoundingSphere();
    this.propGroup.add(ruinInstanced);

    // ---------------------------------------------------------
    // 2. Strategic Boulders / Rocks (InstancedMesh)
    // ---------------------------------------------------------
    const maxRocks = 42;
    const rockGeo = new THREE.DodecahedronGeometry(1, 1);
    const rockMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0x937852 : 0x5a5d5a,
      roughness: 0.86,
      metalness: 0.08,
      flatShading: true,
    });
    const rockInstanced = new THREE.InstancedMesh(rockGeo, rockMat, maxRocks);
    rockInstanced.castShadow = true;
    rockInstanced.receiveShadow = true;

    let rockCount = 0;
    for (let i = 0; i < maxRocks; i++) {
      const angle = rng() * Math.PI * 2;
      const dist = 75 + rng() * 315;
      const x = Math.cos(angle) * dist;
      const z = Math.sin(angle) * dist;

      if (isNearBase(x, z, 65) || isNearSniperSpot(x, z, 18)) continue;
      if (Math.hypot(x, z) < 55) continue; // keep center town streets clear of random rocks

      const y = this.getHeight(x, z);
      const scaleX = 4 + rng() * 4.2;
      const scaleY = 3 + rng() * 3.5;
      const scaleZ = 4 + rng() * 4.2;

      dummy.position.set(x, y + scaleY * 0.35, z);
      dummy.rotation.set(rng() * 0.35, rng() * Math.PI, rng() * 0.35);
      dummy.scale.set(scaleX, scaleY, scaleZ);
      dummy.updateMatrix();
      rockInstanced.setMatrixAt(rockCount, dummy.matrix);
      rockInstanced.setColorAt(
        rockCount,
        new THREE.Color(isDesert ? 0x937852 : 0x5a5d5a).offsetHSL(
          0,
          0,
          (rng() - 0.5) * 0.1
        )
      );

      this.coverObstacles.push({
        id: nextObsId++,
        x,
        z,
        shape: 'circle',
        radius: Math.max(scaleX, scaleZ) * 0.78,
        height: scaleY,
        type: 'rock',
      });
      rockCount++;
    }
    rockInstanced.count = rockCount;
    rockInstanced.instanceMatrix.needsUpdate = true;
    if (rockInstanced.instanceColor) rockInstanced.instanceColor.needsUpdate = true;
    rockInstanced.computeBoundingSphere();
    this.propGroup.add(rockInstanced);

    // ---------------------------------------------------------
    // 3. Instanced Pine Trees (Knockable by tanks!)
    // ---------------------------------------------------------
    const maxTrees = 125;
    const trunkGeo = new THREE.CylinderGeometry(0.35, 0.58, 5, 8);
    trunkGeo.translate(0, 2.5, 0);
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x422d1e, roughness: 0.9 });

    const foliageGeo1 = new THREE.ConeGeometry(3.4, 5, 7);
    foliageGeo1.translate(0, 5.5, 0);
    const foliageGeo2 = new THREE.ConeGeometry(2.4, 4, 7);
    foliageGeo2.translate(0, 8.5, 0);
    const foliageMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0x605634 : 0x244d24,
      roughness: 0.85,
    });

    this.treeTrunkInstanced = new THREE.InstancedMesh(trunkGeo, trunkMat, maxTrees);
    this.treeFoliage1Instanced = new THREE.InstancedMesh(foliageGeo1, foliageMat, maxTrees);
    this.treeFoliage2Instanced = new THREE.InstancedMesh(foliageGeo2, foliageMat, maxTrees);
    this.treeTrunkInstanced.castShadow = true;
    this.treeFoliage1Instanced.castShadow = true;
    this.treeFoliage2Instanced.castShadow = true;

    let treeCount = 0;
    for (let i = 0; i < maxTrees; i++) {
      const angle = rng() * Math.PI * 2;
      const dist = 65 + rng() * 365;
      const tx = Math.cos(angle) * dist;
      const tz = Math.sin(angle) * dist;

      if (isNearBase(tx, tz, 55)) continue;
      if (Math.hypot(tx, tz) < 55) continue;

      const ty = this.getHeight(tx, tz);
      const scale = 0.85 + rng() * 0.45;
      const rotY = rng() * Math.PI * 2;

      dummy.position.set(tx, ty, tz);
      dummy.rotation.set(0, rotY, 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();

      this.treeTrunkInstanced.setMatrixAt(treeCount, dummy.matrix);
      this.treeFoliage1Instanced.setMatrixAt(treeCount, dummy.matrix);
      this.treeFoliage2Instanced.setMatrixAt(treeCount, dummy.matrix);

      const tint = new THREE.Color(isDesert ? 0x605634 : 0x244d24).offsetHSL(
        (rng() - 0.5) * 0.04,
        0,
        (rng() - 0.5) * 0.08
      );
      this.treeFoliage1Instanced.setColorAt(treeCount, tint);
      this.treeFoliage2Instanced.setColorAt(treeCount, tint);

      this.coverObstacles.push({
        id: nextObsId++,
        x: tx,
        z: tz,
        shape: 'circle',
        radius: 0.9,
        height: 8 * scale,
        type: 'tree',
        knockedDown: false,
        fallAngle: 0,
        instanceIdx: treeCount,
        baseY: ty,
        scale,
        baseRotY: rotY,
      });
      treeCount++;
    }
    this.treeTrunkInstanced.count = treeCount;
    this.treeFoliage1Instanced.count = treeCount;
    this.treeFoliage2Instanced.count = treeCount;
    this.treeTrunkInstanced.instanceMatrix.needsUpdate = true;
    this.treeFoliage1Instanced.instanceMatrix.needsUpdate = true;
    this.treeFoliage2Instanced.instanceMatrix.needsUpdate = true;
    if (this.treeFoliage1Instanced.instanceColor) this.treeFoliage1Instanced.instanceColor.needsUpdate = true;
    if (this.treeFoliage2Instanced.instanceColor) this.treeFoliage2Instanced.instanceColor.needsUpdate = true;
    this.treeTrunkInstanced.frustumCulled = false;
    this.treeFoliage1Instanced.frustumCulled = false;
    this.treeFoliage2Instanced.frustumCulled = false;

    this.propGroup.add(
      this.treeTrunkInstanced,
      this.treeFoliage1Instanced,
      this.treeFoliage2Instanced
    );

    // ---------------------------------------------------------
    // 4. INTENTIONAL SNIPER BUSH CLUSTERS & FOLIAGE BELTS
    // ---------------------------------------------------------
    const maxBushes = 115;
    const bushGeo = new THREE.IcosahedronGeometry(2.6, 1);
    bushGeo.scale(1.3, 0.85, 1.3);
    bushGeo.translate(0, 1.45, 0);
    const bushMat = new THREE.MeshStandardMaterial({
      color: isDesert ? 0x6e623d : 0x295924,
      roughness: 0.94,
    });
    const bushInstanced = new THREE.InstancedMesh(bushGeo, bushMat, maxBushes);
    let bushCount = 0;

    const addBush = (bx: number, bz: number, scale: number) => {
      if (bushCount >= maxBushes) return;
      const by = this.getHeight(bx, bz);
      dummy.position.set(bx, by, bz);
      dummy.rotation.set(0, rng() * Math.PI * 2, 0);
      dummy.scale.setScalar(scale);
      dummy.updateMatrix();
      bushInstanced.setMatrixAt(bushCount, dummy.matrix);

      const bTint = new THREE.Color(isDesert ? 0x6e623d : 0x295924).offsetHSL(
        (rng() - 0.5) * 0.04,
        0,
        (rng() - 0.5) * 0.1
      );
      bushInstanced.setColorAt(bushCount, bTint);
      this.bushes.push({ x: bx, z: bz, radius: 3.8 * scale });
      bushCount++;
    };

    // 4A. Place dense 3-bush sniper nests at all Green & Red sniper overwatch spots + scout spots
    const allNests = [
      ...this.sniperBushesGreen,
      ...this.sniperBushesRed,
      ...this.scoutPointsGreen,
      ...this.scoutPointsRed,
    ];
    for (const nest of allNests) {
      addBush(nest.x, nest.z, 1.35);
      addBush(nest.x + (rng() - 0.5) * 6.5, nest.z + (rng() - 0.5) * 6.5, 1.15);
      addBush(nest.x + (rng() - 0.5) * 6.5, nest.z + (rng() - 0.5) * 6.5, 1.1);
    }

    // 4B. Flank bush corridors along map alleys
    while (bushCount < maxBushes) {
      const bx = (rng() - 0.5) * 760;
      const bz = (rng() - 0.5) * 760;
      if (isNearBase(bx, bz, 50)) continue;
      if (Math.hypot(bx, bz) < 42) continue; // keep center paved street clear
      addBush(bx, bz, 0.9 + rng() * 0.45);
    }

    bushInstanced.count = bushCount;
    bushInstanced.instanceMatrix.needsUpdate = true;
    if (bushInstanced.instanceColor) bushInstanced.instanceColor.needsUpdate = true;
    bushInstanced.computeBoundingSphere();
    this.propGroup.add(bushInstanced);

    scene.add(this.propGroup);
  }

  public knockDownTree(obs: TerrainObstacle, pushDirX: number, pushDirZ: number) {
    if (obs.type !== 'tree' || obs.knockedDown) return;
    obs.knockedDown = true;
    obs.fallAngle = 0.01;
    const len = Math.hypot(pushDirX, pushDirZ) || 1;
    obs.fallDirX = pushDirX / len;
    obs.fallDirZ = pushDirZ / len;
    this.treeUpdateDirty = true;
  }

  public isPointInBush(x: number, z: number): boolean {
    for (const b of this.bushes) {
      const dx = x - b.x;
      const dz = z - b.z;
      if (dx * dx + dz * dz <= b.radius * b.radius) {
        return true;
      }
    }
    return false;
  }

  public countBushesBetween(x1: number, z1: number, x2: number, z2: number): number {
    const dx = x2 - x1;
    const dz = z2 - z1;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 1) return 0;

    let count = 0;
    for (const b of this.bushes) {
      const t = THREE.MathUtils.clamp(((b.x - x1) * dx + (b.z - z1) * dz) / lenSq, 0, 1);
      if (t <= 0.04 || t >= 0.96) continue;
      const cx = x1 + dx * t;
      const cz = z1 + dz * t;
      const distSq = (cx - b.x) * (cx - b.x) + (cz - b.z) * (cz - b.z);
      if (distSq <= b.radius * b.radius) {
        count++;
        if (count >= 2) break;
      }
    }
    return count;
  }

  public hasSolidCoverBetween(
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number
  ): boolean {
    const dx = x2 - x1;
    const dz = z2 - z1;
    const lenSq = dx * dx + dz * dz;
    if (lenSq < 0.25) return false;

    for (const obs of this.coverObstacles) {
      if (obs.type === 'tree') continue;

      const tProj = THREE.MathUtils.clamp(((obs.x - x1) * dx + (obs.z - z1) * dz) / lenSq, 0, 1);
      const nearX = x1 + dx * tProj;
      const nearZ = z1 + dz * tProj;
      if (Math.hypot(nearX - obs.x, nearZ - obs.z) > obs.radius + 0.5) continue;

      const obsTopY = this.getHeight(obs.x, obs.z) + obs.height;

      if (obs.shape === 'box' && obs.halfW !== undefined && obs.halfD !== undefined) {
        // Exact 2D segment-vs-OBB slab test
        const rot = obs.rotationY || 0;
        const cosR = Math.cos(-rot);
        const sinR = Math.sin(-rot);
        const sdx = x1 - obs.x;
        const sdz = z1 - obs.z;
        const edx = x2 - obs.x;
        const edz = z2 - obs.z;

        const sx = sdx * cosR - sdz * sinR;
        const sz = sdx * sinR + sdz * cosR;
        const ex = edx * cosR - edz * sinR;
        const ez = edx * sinR + edz * cosR;

        const dLx = ex - sx;
        const dLz = ez - sz;
        let tMin = 0;
        let tMax = 1;

        if (Math.abs(dLx) < 1e-6) {
          if (Math.abs(sx) > obs.halfW) continue;
        } else {
          let tx1 = (-obs.halfW - sx) / dLx;
          let tx2 = (obs.halfW - sx) / dLx;
          if (tx1 > tx2) {
            const tmp = tx1;
            tx1 = tx2;
            tx2 = tmp;
          }
          tMin = Math.max(tMin, tx1);
          tMax = Math.min(tMax, tx2);
          if (tMin > tMax) continue;
        }

        if (Math.abs(dLz) < 1e-6) {
          if (Math.abs(sz) > obs.halfD) continue;
        } else {
          let tz1 = (-obs.halfD - sz) / dLz;
          let tz2 = (obs.halfD - sz) / dLz;
          if (tz1 > tz2) {
            const tmp = tz1;
            tz1 = tz2;
            tz2 = tmp;
          }
          tMin = Math.max(tMin, tz1);
          tMax = Math.min(tMax, tz2);
          if (tMin > tMax) continue;
        }

        const hitT = (tMin + tMax) * 0.5;
        const lineY = THREE.MathUtils.lerp(y1, y2, hitT);
        if (lineY <= obsTopY + 0.15) return true;
      } else {
        const lineY = THREE.MathUtils.lerp(y1, y2, tProj);
        if (
          Math.hypot(nearX - obs.x, nearZ - obs.z) < obs.radius * 0.88 &&
          lineY <= obsTopY + 0.15
        ) {
          return true;
        }
      }
    }
    return false;
  }

  public hasLineOfSight(
    x1: number,
    y1: number,
    z1: number,
    x2: number,
    y2: number,
    z2: number
  ): boolean {
    const dist = Math.hypot(x2 - x1, z2 - z1);
    if (dist > 1.5) {
      const steps = Math.min(12, Math.max(5, Math.floor(dist / 28)));
      for (let s = 1; s < steps; s++) {
        const t = s / steps;
        const px = THREE.MathUtils.lerp(x1, x2, t);
        const pz = THREE.MathUtils.lerp(z1, z2, t);
        const lineY = THREE.MathUtils.lerp(y1, y2, t);
        if (this.getHeight(px, pz) > lineY + 0.25) {
          return false;
        }
      }
    }
    return !this.hasSolidCoverBetween(x1, y1, z1, x2, y2, z2);
  }

  update(delta: number) {
    const now = performance.now() * 0.003;
    const greenFlag = this.greenFlagGroup.getObjectByName('teamFlag') as THREE.Mesh;
    if (greenFlag) {
      greenFlag.rotation.y = Math.sin(now) * 0.15;
    }
    const redFlag = this.redFlagGroup.getObjectByName('teamFlag') as THREE.Mesh;
    if (redFlag) {
      redFlag.rotation.y = Math.sin(now + 1.5) * 0.15;
    }

    if (this.treeUpdateDirty && this.treeTrunkInstanced && this.treeFoliage1Instanced && this.treeFoliage2Instanced) {
      let anyFalling = false;
      for (const obs of this.coverObstacles) {
        if (obs.type === 'tree' && obs.knockedDown && obs.fallAngle !== undefined && obs.fallAngle < Math.PI * 0.46) {
          anyFalling = true;
          obs.fallAngle = Math.min(Math.PI * 0.46, obs.fallAngle + delta * 2.6);

          const idx = obs.instanceIdx!;
          const dummy = this._dummy;
          dummy.position.set(obs.x, obs.baseY || 0, obs.z);

          const ax = -(obs.fallDirZ || 0);
          const az = obs.fallDirX || 1;
          this._fallAxis.set(ax, 0, az).normalize();
          this._fallQuat.setFromAxisAngle(this._fallAxis, obs.fallAngle);
          this._pivotQuat.setFromEuler(new THREE.Euler(0, obs.baseRotY || 0, 0));
          dummy.quaternion.copy(this._fallQuat).multiply(this._pivotQuat);

          dummy.scale.setScalar(obs.scale || 1);
          dummy.updateMatrix();

          this.treeTrunkInstanced.setMatrixAt(idx, dummy.matrix);
          this.treeFoliage1Instanced.setMatrixAt(idx, dummy.matrix);
          this.treeFoliage2Instanced.setMatrixAt(idx, dummy.matrix);
        }
      }
      this.treeTrunkInstanced.instanceMatrix.needsUpdate = true;
      this.treeFoliage1Instanced.instanceMatrix.needsUpdate = true;
      this.treeFoliage2Instanced.instanceMatrix.needsUpdate = true;
      this.treeUpdateDirty = anyFalling;
    }
  }

  dispose() {
    if (this.terrainMesh) {
      this.terrainMesh.geometry.dispose();
      if (Array.isArray(this.terrainMesh.material)) {
        this.terrainMesh.material.forEach((m) => m.dispose());
      } else {
        const mat = this.terrainMesh.material as THREE.MeshStandardMaterial;
        mat.map?.dispose();
        mat.dispose();
      }
    }
    this.propGroup.traverse((obj) => {
      if (obj instanceof THREE.Mesh || obj instanceof THREE.InstancedMesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose());
        } else {
          obj.material.dispose();
        }
      }
    });
  }
}
