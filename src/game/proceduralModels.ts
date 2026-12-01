/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import { ArmorZoneId, TankDefinition } from '../types.ts';

// Cache procedural camo textures
const camoTextureCache: Record<string, THREE.CanvasTexture> = {};
let baseTrackTexCanvas: HTMLCanvasElement | null = null;
let contactShadowTexture: THREE.CanvasTexture | null = null;

function getProceduralCamoTexture(baseHex: string, pattern: string): THREE.CanvasTexture {
  const key = `${baseHex}_${pattern}`;
  if (camoTextureCache[key]) return camoTextureCache[key];

  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 512;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = baseHex;
  ctx.fillRect(0, 0, 512, 512);

  // Deterministic pseudo-random pattern per tank camo key
  let seed = 1337;
  for (let i = 0; i < key.length; i++) seed = (seed * 31 + key.charCodeAt(i)) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  const secondaryColor = pattern === 'desert' ? '#6b5438' : '#263622';
  const tertiaryColor = pattern === 'desert' ? '#8a7251' : '#1a2517';

  ctx.fillStyle = secondaryColor;
  for (let i = 0; i < 28; i++) {
    ctx.beginPath();
    ctx.ellipse(
      rand() * 512,
      rand() * 512,
      28 + rand() * 56,
      18 + rand() * 42,
      rand() * Math.PI,
      0,
      Math.PI * 2
    );
    ctx.fill();
  }

  ctx.fillStyle = tertiaryColor;
  for (let i = 0; i < 22; i++) {
    ctx.beginPath();
    ctx.ellipse(
      rand() * 512,
      rand() * 512,
      18 + rand() * 38,
      14 + rand() * 28,
      rand() * Math.PI,
      0,
      Math.PI * 2
    );
    ctx.fill();
  }

  // Subtle rolled steel armor plate texture & rivets
  ctx.strokeStyle = 'rgba(0,0,0,0.22)';
  ctx.lineWidth = 2;
  ctx.strokeRect(4, 4, 504, 504);
  ctx.strokeRect(64, 64, 384, 384);

  ctx.fillStyle = 'rgba(255,255,255,0.06)';
  for (let x = 24; x < 500; x += 48) {
    ctx.fillRect(x, 12, 4, 4);
    ctx.fillRect(x, 496, 4, 4);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  camoTextureCache[key] = texture;
  return texture;
}

function getTrackTreadCanvas(): HTMLCanvasElement {
  if (baseTrackTexCanvas) return baseTrackTexCanvas;
  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  ctx.fillStyle = '#181a1d';
  ctx.fillRect(0, 0, 128, 256);

  // Track links & metallic grouser bars
  for (let y = 0; y < 256; y += 32) {
    ctx.fillStyle = '#2c3036';
    ctx.fillRect(4, y + 3, 120, 18);
    ctx.fillStyle = '#3f454d';
    ctx.fillRect(10, y + 8, 44, 7);
    ctx.fillRect(74, y + 8, 44, 7);
    // Center guide horn
    ctx.fillStyle = '#111316';
    ctx.fillRect(58, y + 2, 12, 26);
  }

  baseTrackTexCanvas = canvas;
  return canvas;
}

function createTrackBeltTexture(): THREE.CanvasTexture {
  const tex = new THREE.CanvasTexture(getTrackTreadCanvas());
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 10);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function getContactShadowTexture(): THREE.CanvasTexture {
  if (contactShadowTexture) return contactShadowTexture;
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 256;
  const ctx = canvas.getContext('2d')!;

  const gradient = ctx.createRadialGradient(128, 128, 28, 128, 128, 122);
  gradient.addColorStop(0, 'rgba(0, 0, 0, 0.72)');
  gradient.addColorStop(0.62, 'rgba(0, 0, 0, 0.35)');
  gradient.addColorStop(1, 'rgba(0, 0, 0, 0)');

  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 256, 256);

  contactShadowTexture = new THREE.CanvasTexture(canvas);
  return contactShadowTexture;
}

function tagArmorZone(obj: THREE.Object3D, zone: ArmorZoneId) {
  obj.userData.armorZone = zone;
  obj.traverse((child) => {
    child.userData.armorZone = zone;
  });
}

/**
 * Creates a beveled extruded mesh along X centered at x = 0 from a 2D (z, y) side-profile shape.
 * Because ExtrudeGeometry extrudes along +Z from XY plane, we map shape (x -> Z, y -> Y) then rotateY(-PI/2) or (+PI/2).
 * Let's map: shape(x = zCoord, y = yCoord) -> rotateY(+Math.PI / 2) puts +shapeX along -Z?
 * Let's verify: (x, y, z) rotated +PI/2 around Y:
 * x' = z, y' = y, z' = -x.
 * So shapeX -> -Z! Better: rotateY(-Math.PI / 2):
 * x' = -z, y' = y, z' = +x!
 * Thus shape(z, y) extruded from zExtrude = -width/2 .. +width/2 and rotated -PI/2 around Y gives exact world (+Z forward, +Y up, X width)!
 */
function createExtrudedProfile(
  pointsZY: [number, number][],
  widthX: number,
  bevelSize = 0.04
): THREE.ExtrudeGeometry {
  const shape = new THREE.Shape();
  shape.moveTo(pointsZY[0][0], pointsZY[0][1]);
  for (let i = 1; i < pointsZY.length; i++) {
    shape.lineTo(pointsZY[i][0], pointsZY[i][1]);
  }
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    steps: 1,
    depth: Math.max(0.05, widthX - bevelSize * 2),
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 2,
  });

  // Center extrusion depth around 0 before rotating into X axis
  geo.translate(0, 0, -(widthX - bevelSize * 2) * 0.5);
  geo.rotateY(-Math.PI / 2);
  geo.computeVertexNormals();
  return geo;
}

export interface TankMeshBundle {
  rootGroup: THREE.Group;
  hullGroup: THREE.Group;
  turretGroup: THREE.Group;
  mantletGroup: THREE.Group;
  gunBarrelMesh: THREE.Group;
  muzzlePoint: THREE.Object3D;
  leftTracks: THREE.Group;
  rightTracks: THREE.Group;
  leftWheels: THREE.Object3D[];
  rightWheels: THREE.Object3D[];
  steeringWheels: THREE.Object3D[];
  leftTrackTexture: THREE.CanvasTexture;
  rightTrackTexture: THREE.CanvasTexture;
  wheelRadius: number;
  recoilOffset: number;
  isDestroyedVisual: boolean;
}

export function buildTank3D(
  tankDef: TankDefinition,
  team: 'green' | 'red',
  isPlayer: boolean
): TankMeshBundle {
  const root = new THREE.Group();
  root.name = `tank_${tankDef.id}_${team}`;

  const isDestroyer = tankDef.tankClass === 'destroyer';
  const isHeavy = tankDef.tankClass === 'heavy';
  const isLight = tankDef.tankClass === 'light';
  const isWheeled = tankDef.tankClass === 'wheeled';
  const isSPG = tankDef.tankClass === 'spg';
  const isGermanHeavy = tankDef.id === 'tiger_2' || tankDef.id === 'e75_heavy';
  const isIS3 = tankDef.id === 'is3_heavy';
  const isAMX = tankDef.id === 'amx13_75';
  const isGrille = tankDef.id === 'grille_15';

  const installedGun =
    tankDef.guns.find((g) => g.id === tankDef.installedGunId) || tankDef.guns[0];
  const barrelLength = installedGun ? installedGun.barrelLength : 4.0;

  // Materials (varied roughness & metalness for realistic armored steel vs rubber/gunmetal)
  const camoMap = getProceduralCamoTexture(tankDef.baseColor, tankDef.camoPattern);
  const armorMat = new THREE.MeshStandardMaterial({
    map: camoMap,
    roughness: 0.68,
    metalness: 0.28,
  });

  const darkArmorMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(tankDef.baseColor).multiplyScalar(0.75),
    roughness: 0.78,
    metalness: 0.25,
  });

  const steelMat = new THREE.MeshStandardMaterial({
    color: 0x262a2f,
    roughness: 0.42,
    metalness: 0.78,
  });

  const wheelRimMat = new THREE.MeshStandardMaterial({
    map: camoMap,
    roughness: 0.65,
    metalness: 0.35,
  });

  const rubberMat = new THREE.MeshStandardMaterial({
    color: 0x16181b,
    roughness: 0.92,
    metalness: 0.08,
  });

  const leftTrackTexture = createTrackBeltTexture();
  const rightTrackTexture = createTrackBeltTexture();

  const leftTrackMat = new THREE.MeshStandardMaterial({
    map: leftTrackTexture,
    roughness: 0.88,
    metalness: 0.35,
  });

  const rightTrackMat = new THREE.MeshStandardMaterial({
    map: rightTrackTexture,
    roughness: 0.88,
    metalness: 0.35,
  });

  const insigniaColor = team === 'green' ? 0x22c55e : 0xef4444;
  const insigniaMat = new THREE.MeshStandardMaterial({
    color: insigniaColor,
    roughness: 0.45,
    metalness: 0.35,
  });

  const hullL = tankDef.hullLength;
  const hullW = tankDef.hullWidth;
  const hullH = tankDef.hullHeight;
  const halfL = hullL * 0.5;

  // 1. Soft Contact Shadow Plane sitting flush on ground (y = 0.03)
  const shadowGeo = new THREE.PlaneGeometry(hullW * 1.55, hullL * 1.38);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: getContactShadowTexture(),
    transparent: true,
    opacity: 0.62,
    depthWrite: false,
  });
  const shadowMesh = new THREE.Mesh(shadowGeo, shadowMat);
  shadowMesh.position.y = 0.03;
  root.add(shadowMesh);

  // 2. Grounded Chassis / Hull Group (bottom of tracks is at y = 0.00!)
  const hullGroup = new THREE.Group();
  hullGroup.position.y = 0;
  root.add(hullGroup);

  const trackWidth = isHeavy ? hullW * 0.22 : isWheeled ? hullW * 0.16 : hullW * 0.19;
  const innerHullW = isWheeled ? hullW * 0.72 : hullW - trackWidth * 0.4;
  const groundClearance = isWheeled ? 0.54 : 0.36;
  const deckY = groundClearance + hullH * 0.72;

  // Main Extruded Hull Side Profile (clean continuous angled glacis + lower glacis + rear slope!)
  const hullProfile: [number, number][] = isWheeled
    ? [
        [-halfL + 0.3, groundClearance],
        [halfL - 0.65, groundClearance],
        [halfL + 0.12, groundClearance + hullH * 0.44],
        [halfL - 0.85, deckY],
        [-halfL + 0.15, deckY],
        [-halfL - 0.1, groundClearance + hullH * 0.48],
      ]
    : [
        [-halfL + 0.25, groundClearance],
        [halfL - 0.55, groundClearance],
        [halfL + 0.05, groundClearance + hullH * 0.35],
        [halfL - 0.65, deckY],
        [-halfL + 0.1, deckY],
        [-halfL - 0.15, groundClearance + hullH * 0.42],
      ];
  const mainHullGeo = createExtrudedProfile(hullProfile, innerHullW, 0.05);
  const mainHullMesh = new THREE.Mesh(mainHullGeo, armorMat);
  mainHullMesh.castShadow = true;
  mainHullMesh.receiveShadow = true;
  tagArmorZone(mainHullMesh, 'upper_glacis');
  hullGroup.add(mainHullMesh);

  // Dedicated Front Armor Hitbox Plates (Lower Glacis НЛД & Upper Glacis ВЛД)
  const lowerGlacisGeo = new THREE.BoxGeometry(innerHullW * 0.94, hullH * 0.34, 0.26);
  const lowerGlacisMesh = new THREE.Mesh(lowerGlacisGeo, darkArmorMat);
  lowerGlacisMesh.position.set(0, groundClearance + hullH * 0.18, halfL - 0.25);
  lowerGlacisMesh.rotation.x = Math.PI * 0.24;
  lowerGlacisMesh.castShadow = true;
  tagArmorZone(lowerGlacisMesh, 'lower_glacis');
  hullGroup.add(lowerGlacisMesh);

  // IS-3 iconic pike-nose beak highlight
  if (isIS3) {
    const pikeGeo = new THREE.ConeGeometry(innerHullW * 0.48, 0.95, 4);
    pikeGeo.rotateY(Math.PI / 4);
    pikeGeo.rotateX(Math.PI / 2);
    pikeGeo.scale(1, 0.55, 1);
    const pikeMesh = new THREE.Mesh(pikeGeo, armorMat);
    pikeMesh.position.set(0, groundClearance + hullH * 0.42, halfL - 0.15);
    pikeMesh.castShadow = true;
    tagArmorZone(pikeMesh, 'upper_glacis');
    hullGroup.add(pikeMesh);
  }

  // Hull Side Armor Plates & Sponsons (so side shots hit hull_side accurately)
  for (const side of [-1, 1]) {
    const sponsonGeo = new THREE.BoxGeometry(0.16, hullH * 0.36, hullL * 0.82);
    const sponsonMesh = new THREE.Mesh(sponsonGeo, armorMat);
    sponsonMesh.position.set(side * (innerHullW * 0.5 + 0.04), deckY - hullH * 0.2, -0.05);
    sponsonMesh.castShadow = true;
    sponsonMesh.receiveShadow = true;
    tagArmorZone(sponsonMesh, 'hull_side');
    hullGroup.add(sponsonMesh);

    const badgeGeo = new THREE.BoxGeometry(0.05, 0.26, 0.5);
    const badgeMesh = new THREE.Mesh(badgeGeo, insigniaMat);
    badgeMesh.position.set(side * (innerHullW * 0.5 + 0.13), deckY - hullH * 0.18, 0.2);
    tagArmorZone(badgeMesh, 'hull_side');
    hullGroup.add(badgeMesh);
  }

  // Rear Engine Deck Louvers & Rear Armor Plate
  const engineDeckGeo = new THREE.BoxGeometry(innerHullW * 0.78, 0.12, hullL * 0.32);
  const engineDeckMesh = new THREE.Mesh(engineDeckGeo, steelMat);
  engineDeckMesh.position.set(0, deckY + 0.04, isSPG ? hullL * 0.22 : -hullL * 0.27);
  engineDeckMesh.castShadow = true;
  tagArmorZone(engineDeckMesh, 'hull_rear');
  hullGroup.add(engineDeckMesh);

  const rearPlateGeo = new THREE.BoxGeometry(innerHullW * 0.9, hullH * 0.48, 0.2);
  const rearPlateMesh = new THREE.Mesh(rearPlateGeo, darkArmorMat);
  rearPlateMesh.position.set(0, groundClearance + hullH * 0.38, -halfL + 0.04);
  rearPlateMesh.rotation.x = -0.22;
  tagArmorZone(rearPlateMesh, 'hull_rear');
  hullGroup.add(rearPlateMesh);

  // SPG Rear Hydraulic Recoil Spades
  if (isSPG) {
    for (const side of [-1, 1]) {
      const spade = new THREE.Mesh(new THREE.BoxGeometry(0.45, 0.55, 0.16), steelMat);
      spade.position.set(side * (innerHullW * 0.34), groundClearance + 0.12, -halfL - 0.12);
      spade.rotation.x = 0.45;
      spade.castShadow = true;
      tagArmorZone(spade, 'hull_rear');
      hullGroup.add(spade);
    }
  }

  // Symmetric Twin Exhaust Pipes
  for (const side of [-1, 1]) {
    const exhaustGeo = new THREE.CylinderGeometry(0.09, 0.11, 0.65, 8);
    exhaustGeo.rotateX(Math.PI * 0.32);
    const exhaustMesh = new THREE.Mesh(exhaustGeo, steelMat);
    exhaustMesh.position.set(side * (innerHullW * 0.32), deckY - 0.05, -halfL - 0.08);
    exhaustMesh.castShadow = true;
    tagArmorZone(exhaustMesh, 'hull_rear');
    hullGroup.add(exhaustMesh);
  }

  // Front Headlight
  const headlightMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(0.1, 0.1, 0.16, 10),
    new THREE.MeshStandardMaterial({
      color: isPlayer ? 0xfef08a : 0x94a3b8,
      emissive: isPlayer ? 0xfde047 : 0x000000,
      emissiveIntensity: isPlayer ? 0.5 : 0,
      roughness: 0.3,
    })
  );
  headlightMesh.rotation.x = Math.PI / 2;
  headlightMesh.position.set(innerHullW * 0.32, deckY + 0.06, halfL - 0.62);
  hullGroup.add(headlightMesh);

  // 3. Running Gear: 8x8 Combat Wheels for Wheeled Scouts OR Grounded Tracks for Tracked Tanks
  const leftTracks = new THREE.Group();
  const rightTracks = new THREE.Group();
  hullGroup.add(leftTracks);
  hullGroup.add(rightTracks);

  const leftWheels: THREE.Object3D[] = [];
  const rightWheels: THREE.Object3D[] = [];
  const steeringWheels: THREE.Object3D[] = [];

  let wheelRadius = isHeavy ? 0.38 : isLight ? 0.33 : 0.36;

  if (isWheeled) {
    // 8x8 Armored Scout Vehicle Tires (Bottom of tire touches y = 0.00!)
    wheelRadius = 0.56;
    const tireWidth = 0.36;
    const tireGeo = new THREE.CylinderGeometry(wheelRadius, wheelRadius, tireWidth, 20);
    tireGeo.rotateZ(Math.PI / 2);
    const rimGeo = new THREE.CylinderGeometry(wheelRadius * 0.58, wheelRadius * 0.58, tireWidth * 1.06, 12);
    rimGeo.rotateZ(Math.PI / 2);
    const hubGeo = new THREE.CylinderGeometry(wheelRadius * 0.24, wheelRadius * 0.24, tireWidth * 1.12, 8);
    hubGeo.rotateZ(Math.PI / 2);

    const axleOffsets = [-hullL * 0.37, -hullL * 0.13, hullL * 0.13, hullL * 0.37];

    for (const side of [-1, 1]) {
      const sideGroup = side === 1 ? leftTracks : rightTracks;
      const wheelArray = side === 1 ? leftWheels : rightWheels;
      const wheelX = side * (hullW * 0.48);

      // Mudguard flared strip over wheel wells
      const flareGeo = new THREE.BoxGeometry(tireWidth * 1.05, 0.08, hullL * 0.94);
      const flareMesh = new THREE.Mesh(flareGeo, darkArmorMat);
      flareMesh.position.set(wheelX, wheelRadius * 2.08, 0);
      flareMesh.castShadow = true;
      hullGroup.add(flareMesh);

      for (let aIdx = 0; aIdx < axleOffsets.length; aIdx++) {
        const wz = axleOffsets[aIdx];
        const steerPivot = new THREE.Group();
        steerPivot.position.set(wheelX, wheelRadius, wz);

        // Suspension strut connecting axle to chassis
        const strut = new THREE.Mesh(
          new THREE.BoxGeometry(Math.abs(wheelX) - innerHullW * 0.42, 0.12, 0.14),
          steelMat
        );
        strut.position.set(-side * 0.22, 0.08, 0);
        steerPivot.add(strut);

        const spinPivot = new THREE.Group();
        const tireMesh = new THREE.Mesh(tireGeo, rubberMat);
        tireMesh.castShadow = true;
        tireMesh.receiveShadow = true;
        const rimMesh = new THREE.Mesh(rimGeo, wheelRimMat);
        const hubMesh = new THREE.Mesh(hubGeo, steelMat);
        spinPivot.add(tireMesh, rimMesh, hubMesh);
        tagArmorZone(spinPivot, 'tracks');

        steerPivot.add(spinPivot);
        sideGroup.add(steerPivot);
        wheelArray.push(spinPivot);

        // Front axle (aIdx === 3) turns dynamically when steering
        if (aIdx === 3) {
          steeringWheels.push(steerPivot);
        }
      }
    }
  } else {
    // Grounded Tracks, Roadwheels, Drive Sprockets & Idlers
    const wheelCount = isHeavy ? 6 : isLight ? 4 : 5;
    const trackThickness = 0.09;
    const wheelCenterY = wheelRadius + trackThickness * 0.6;
    const trackHalfSpan = hullL * 0.45;
    const wheelSpan = hullL * 0.36;

    const trackLoopProfile: [number, number][] = [
      [-trackHalfSpan + 0.15, wheelCenterY - wheelRadius * 0.55],
      [-wheelSpan, 0.0],
      [wheelSpan, 0.0],
      [trackHalfSpan - 0.1, wheelCenterY - wheelRadius * 0.4],
      [trackHalfSpan, wheelCenterY + wheelRadius * 0.72],
      [wheelSpan, wheelCenterY + wheelRadius * 1.12],
      [-wheelSpan, wheelCenterY + wheelRadius * 1.12],
      [-trackHalfSpan, wheelCenterY + wheelRadius * 0.8],
    ];
    const outerTrackGeo = createExtrudedProfile(trackLoopProfile, trackWidth, 0.015);
    const innerFrameGeo = new THREE.BoxGeometry(trackWidth * 0.65, wheelRadius * 1.25, hullL * 0.76);

    const roadWheelGeo = new THREE.CylinderGeometry(wheelRadius, wheelRadius, trackWidth * 0.88, 16);
    roadWheelGeo.rotateZ(Math.PI / 2);
    const hubGeo = new THREE.CylinderGeometry(wheelRadius * 0.4, wheelRadius * 0.4, trackWidth * 0.96, 8);
    hubGeo.rotateZ(Math.PI / 2);

    const sprocketGeo = new THREE.CylinderGeometry(wheelRadius * 0.88, wheelRadius * 0.88, trackWidth * 0.9, 10);
    sprocketGeo.rotateZ(Math.PI / 2);

    for (const side of [-1, 1]) {
      const trackGroup = side === 1 ? leftTracks : rightTracks;
      const wheelArray = side === 1 ? leftWheels : rightWheels;
      const trackMat = side === 1 ? leftTrackMat : rightTrackMat;
      const trackX = side * (innerHullW * 0.5 + trackWidth * 0.48);

      const beltMesh = new THREE.Mesh(outerTrackGeo, trackMat);
      beltMesh.position.set(trackX, 0, 0);
      beltMesh.castShadow = true;
      beltMesh.receiveShadow = true;
      tagArmorZone(beltMesh, 'tracks');
      trackGroup.add(beltMesh);

      const innerFrame = new THREE.Mesh(innerFrameGeo, rubberMat);
      innerFrame.position.set(trackX, wheelCenterY + 0.06, 0);
      tagArmorZone(innerFrame, 'tracks');
      trackGroup.add(innerFrame);

      for (let w = 0; w < wheelCount; w++) {
        const wz = ((w / (wheelCount - 1)) - 0.5) * (wheelSpan * 2);
        const wheelPivot = new THREE.Group();
        wheelPivot.position.set(trackX, wheelCenterY, wz);

        const tireMesh = new THREE.Mesh(roadWheelGeo, rubberMat);
        const rimMesh = new THREE.Mesh(
          new THREE.CylinderGeometry(wheelRadius * 0.72, wheelRadius * 0.72, trackWidth * 0.92, 12).rotateZ(Math.PI / 2),
          wheelRimMat
        );
        const hubMesh = new THREE.Mesh(hubGeo, steelMat);
        tireMesh.castShadow = true;
        wheelPivot.add(tireMesh, rimMesh, hubMesh);
        tagArmorZone(wheelPivot, 'tracks');

        trackGroup.add(wheelPivot);
        wheelArray.push(wheelPivot);
      }

      const idlerPivot = new THREE.Group();
      idlerPivot.position.set(trackX, wheelCenterY + wheelRadius * 0.52, trackHalfSpan - 0.14);
      const idlerMesh = new THREE.Mesh(sprocketGeo, steelMat);
      const idlerHub = new THREE.Mesh(hubGeo, wheelRimMat);
      idlerPivot.add(idlerMesh, idlerHub);
      tagArmorZone(idlerPivot, 'tracks');
      trackGroup.add(idlerPivot);
      wheelArray.push(idlerPivot);

      const sprocketPivot = new THREE.Group();
      sprocketPivot.position.set(trackX, wheelCenterY + wheelRadius * 0.56, -trackHalfSpan + 0.14);
      const sprocketMesh = new THREE.Mesh(sprocketGeo, steelMat);
      const sprocketHub = new THREE.Mesh(hubGeo, wheelRimMat);
      sprocketPivot.add(sprocketMesh, sprocketHub);
      tagArmorZone(sprocketPivot, 'tracks');
      trackGroup.add(sprocketPivot);
      wheelArray.push(sprocketPivot);

      const fenderGeo = new THREE.BoxGeometry(trackWidth * 1.08, 0.08, hullL * 0.96);
      const fenderMesh = new THREE.Mesh(fenderGeo, armorMat);
      fenderMesh.position.set(trackX, wheelCenterY + wheelRadius * 1.24, 0);
      fenderMesh.castShadow = true;
      tagArmorZone(fenderMesh, 'tracks');
      hullGroup.add(fenderMesh);

      if (isGermanHeavy || isIS3) {
        const skirtGeo = new THREE.BoxGeometry(0.08, 0.42, hullL * 0.88);
        const skirtMesh = new THREE.Mesh(skirtGeo, darkArmorMat);
        skirtMesh.position.set(trackX + side * (trackWidth * 0.56), wheelCenterY + wheelRadius * 0.65, 0);
        skirtMesh.castShadow = true;
        tagArmorZone(skirtMesh, 'tracks');
        hullGroup.add(skirtMesh);
      }
    }
  }

  // 4. Turret Assembly (or Casemate / SPG Fighting Compartment)
  const turretGroup = new THREE.Group();
  const turretBaseY = deckY + 0.04;
  turretGroup.position.set(
    0,
    turretBaseY,
    isSPG || isGrille ? -hullL * 0.15 : isDestroyer ? hullL * 0.06 : 0.08
  );
  hullGroup.add(turretGroup);

  const turretWidth = isHeavy
    ? hullW * 0.72
    : isWheeled
    ? hullW * 0.58
    : isLight
    ? hullW * 0.62
    : hullW * 0.66;
  const turretHeight = isHeavy ? 0.86 : isWheeled ? 0.52 : isLight ? 0.64 : isSPG ? 0.9 : 0.74;
  const turretLength = isHeavy ? hullL * 0.52 : isWheeled ? hullL * 0.36 : hullL * 0.45;

  if (isSPG || isGrille) {
    // Open-Top Artillery / Grille 15 Rear Shielded Fighting Compartment
    const shieldW = hullW * 0.72;
    const shieldH = isSPG ? 0.92 : 0.78;
    const frontShield = new THREE.Mesh(new THREE.BoxGeometry(shieldW, shieldH, 0.18), armorMat);
    frontShield.position.set(0, shieldH * 0.5, turretLength * 0.4);
    frontShield.rotation.x = -0.22;
    frontShield.castShadow = true;
    tagArmorZone(frontShield, 'turret_front');
    turretGroup.add(frontShield);

    for (const side of [-1, 1]) {
      const sideShield = new THREE.Mesh(new THREE.BoxGeometry(0.14, shieldH * 0.92, turretLength * 0.95), darkArmorMat);
      sideShield.position.set(side * (shieldW * 0.48), shieldH * 0.45, 0);
      sideShield.castShadow = true;
      tagArmorZone(sideShield, 'turret_side');
      turretGroup.add(sideShield);
    }

    // Gun mount pedestal + heavy breech block
    const pedestal = new THREE.Mesh(new THREE.CylinderGeometry(0.45, 0.55, 0.48, 12), steelMat);
    pedestal.position.set(0, 0.24, 0.1);
    turretGroup.add(pedestal);
  } else if (isDestroyer) {
    // Sloped SU-100 Casemate superstructure
    const casemateProfile: [number, number][] = [
      [-hullL * 0.25, 0],
      [hullL * 0.3, 0],
      [hullL * 0.14, 0.96],
      [-hullL * 0.24, 0.92],
    ];
    const casemateGeo = createExtrudedProfile(casemateProfile, hullW * 0.78, 0.05);
    const casemateMesh = new THREE.Mesh(casemateGeo, armorMat);
    casemateMesh.castShadow = true;
    casemateMesh.receiveShadow = true;
    tagArmorZone(casemateMesh, 'turret_front');
    turretGroup.add(casemateMesh);
  } else if (isWheeled) {
    // Sleek Low-Profile Recon Turret for Wheeled Scouts
    const reconProfile: [number, number][] = [
      [-turretLength * 0.52, 0],
      [turretLength * 0.48, 0],
      [turretLength * 0.3, turretHeight],
      [-turretLength * 0.48, turretHeight * 0.88],
    ];
    const reconGeo = createExtrudedProfile(reconProfile, turretWidth, 0.04);
    const reconMesh = new THREE.Mesh(reconGeo, armorMat);
    reconMesh.castShadow = true;
    reconMesh.receiveShadow = true;
    tagArmorZone(reconMesh, 'turret_front');
    turretGroup.add(reconMesh);
  } else if (isIS3) {
    // IS-3 Pike/Dome frying-pan cast turret
    const domeGeo = new THREE.SphereGeometry(turretWidth * 0.56, 20, 12, 0, Math.PI * 2, 0, Math.PI * 0.5);
    const domeMesh = new THREE.Mesh(domeGeo, armorMat);
    domeMesh.scale.set(1.05, 0.68, 1.28);
    domeMesh.position.set(0, 0, -0.1);
    domeMesh.castShadow = true;
    domeMesh.receiveShadow = true;
    tagArmorZone(domeMesh, 'turret_front');
    turretGroup.add(domeMesh);

    const rearBustle = new THREE.Mesh(
      new THREE.BoxGeometry(turretWidth * 0.72, 0.42, turretLength * 0.35),
      darkArmorMat
    );
    rearBustle.position.set(0, 0.28, -turretLength * 0.45);
    tagArmorZone(rearBustle, 'turret_rear');
    turretGroup.add(rearBustle);
  } else if (isGermanHeavy) {
    // Tiger II / E-75 Henschel sloped turret + armored bustle
    const henschelProfile: [number, number][] = [
      [-turretLength * 0.58, 0],
      [turretLength * 0.48, 0],
      [turretLength * 0.35, turretHeight],
      [-turretLength * 0.52, turretHeight * 0.95],
    ];
    const turretGeo = createExtrudedProfile(henschelProfile, turretWidth * 0.92, 0.06);
    const turretMesh = new THREE.Mesh(turretGeo, armorMat);
    turretMesh.castShadow = true;
    turretMesh.receiveShadow = true;
    tagArmorZone(turretMesh, 'turret_front');
    turretGroup.add(turretMesh);

    for (const side of [-1, 1]) {
      const cheek = new THREE.Mesh(
        new THREE.BoxGeometry(0.14, turretHeight * 0.78, turretLength * 0.75),
        darkArmorMat
      );
      cheek.position.set(side * (turretWidth * 0.46), turretHeight * 0.44, -0.05);
      cheek.rotation.z = -side * 0.16;
      tagArmorZone(cheek, 'turret_side');
      turretGroup.add(cheek);
    }
    const bustle = new THREE.Mesh(
      new THREE.BoxGeometry(turretWidth * 0.72, turretHeight * 0.65, 0.55),
      steelMat
    );
    bustle.position.set(0, turretHeight * 0.48, -turretLength * 0.62);
    tagArmorZone(bustle, 'turret_rear');
    turretGroup.add(bustle);
  } else if (isAMX) {
    // AMX 13-75 Oscillating FL-10 Turret
    const lowerCradle = new THREE.Mesh(
      new THREE.CylinderGeometry(turretWidth * 0.4, turretWidth * 0.46, 0.32, 12),
      darkArmorMat
    );
    lowerCradle.position.y = 0.16;
    tagArmorZone(lowerCradle, 'turret_side');
    turretGroup.add(lowerCradle);

    const upperBody = new THREE.Mesh(
      new THREE.BoxGeometry(turretWidth * 0.76, 0.46, turretLength * 1.1),
      armorMat
    );
    upperBody.position.set(0, 0.5, -0.2);
    upperBody.castShadow = true;
    tagArmorZone(upperBody, 'turret_front');
    turretGroup.add(upperBody);
  } else {
    // Classic Cast/Welded Turret (T-34-85, Sherman, KV-1)
    const bodyGeo = new THREE.CylinderGeometry(
      turretWidth * 0.42,
      turretWidth * 0.54,
      turretHeight,
      16
    );
    const bodyMesh = new THREE.Mesh(bodyGeo, armorMat);
    bodyMesh.scale.set(1.0, 1.0, 1.24);
    bodyMesh.position.set(0, turretHeight * 0.5, -0.05);
    bodyMesh.castShadow = true;
    bodyMesh.receiveShadow = true;
    tagArmorZone(bodyMesh, 'turret_front');
    turretGroup.add(bodyMesh);

    const bustle = new THREE.Mesh(
      new THREE.BoxGeometry(turretWidth * 0.65, turretHeight * 0.62, turretLength * 0.36),
      darkArmorMat
    );
    bustle.position.set(0, turretHeight * 0.46, -turretLength * 0.48);
    bustle.castShadow = true;
    tagArmorZone(bustle, 'turret_rear');
    turretGroup.add(bustle);
  }

  // Commander Cupola & Radio Antenna
  if (!isDestroyer && !isSPG) {
    const cupolaGeo = new THREE.CylinderGeometry(0.24, 0.29, 0.24, 12);
    const cupolaMesh = new THREE.Mesh(cupolaGeo, steelMat);
    cupolaMesh.position.set(turretWidth * 0.24, turretHeight + 0.08, -turretLength * 0.14);
    cupolaMesh.castShadow = true;
    tagArmorZone(cupolaMesh, 'cupola');
    turretGroup.add(cupolaMesh);

    const antennaGeo = new THREE.CylinderGeometry(0.015, 0.025, isWheeled ? 2.4 : 2.0, 6);
    antennaGeo.translate(0, isWheeled ? 1.2 : 1.0, 0);
    const antennaMesh = new THREE.Mesh(antennaGeo, steelMat);
    antennaMesh.position.set(-turretWidth * 0.28, turretHeight, -turretLength * 0.28);
    turretGroup.add(antennaMesh);
  }

  // 5. Gun Mantlet (elevation pivot)
  const mantletGroup = new THREE.Group();
  const mantletZ = isSPG || isGrille ? 0.3 : isDestroyer ? hullL * 0.2 : turretLength * 0.45;
  const mantletY = isSPG || isGrille ? 0.65 : isDestroyer ? 0.55 : turretHeight * 0.5;
  mantletGroup.position.set(0, mantletY, mantletZ);
  turretGroup.add(mantletGroup);

  const mantletMesh = new THREE.Mesh(
    new THREE.CylinderGeometry(isSPG ? 0.32 : 0.28, isSPG ? 0.36 : 0.32, 0.72, 12).rotateZ(Math.PI / 2),
    steelMat
  );
  mantletMesh.scale.set(1.0, 1.15, 0.9);
  mantletMesh.castShadow = true;
  tagArmorZone(mantletMesh, 'mantlet');
  mantletGroup.add(mantletMesh);

  // 6. Recoil Barrel Assembly
  const gunBarrelMesh = new THREE.Group();
  mantletGroup.add(gunBarrelMesh);

  const barrelRadiusTop = isSPG ? 0.13 : isWheeled ? 0.065 : 0.075;
  const barrelRadiusBot = isSPG ? 0.18 : isWheeled ? 0.1 : 0.125;
  const barrelTubeGeo = new THREE.CylinderGeometry(barrelRadiusTop, barrelRadiusBot, barrelLength, 14);
  barrelTubeGeo.rotateX(Math.PI / 2);
  barrelTubeGeo.translate(0, 0, barrelLength * 0.5);
  const barrelTube = new THREE.Mesh(barrelTubeGeo, steelMat);
  barrelTube.castShadow = true;
  tagArmorZone(barrelTube, 'mantlet');
  gunBarrelMesh.add(barrelTube);

  if (barrelLength >= 4.2 && !isSPG) {
    const evacGeo = new THREE.CylinderGeometry(0.135, 0.135, 0.52, 12);
    evacGeo.rotateX(Math.PI / 2);
    const evacMesh = new THREE.Mesh(evacGeo, darkArmorMat);
    evacMesh.position.set(0, 0, barrelLength * 0.56);
    evacMesh.castShadow = true;
    gunBarrelMesh.add(evacMesh);
  }

  // Heavy Howitzer Recoil Cradle for SPG
  if (isSPG) {
    const cradleMesh = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.32, 1.5), darkArmorMat);
    cradleMesh.position.set(0, -0.12, 0.6);
    gunBarrelMesh.add(cradleMesh);
  }

  const muzzleGeo = new THREE.BoxGeometry(isSPG ? 0.36 : 0.26, isSPG ? 0.28 : 0.2, 0.42);
  const muzzleMesh = new THREE.Mesh(muzzleGeo, steelMat);
  muzzleMesh.position.set(0, 0, barrelLength);
  muzzleMesh.castShadow = true;
  gunBarrelMesh.add(muzzleMesh);

  const coaxGeo = new THREE.CylinderGeometry(0.025, 0.03, 0.55, 6);
  coaxGeo.rotateX(Math.PI / 2);
  const coaxMesh = new THREE.Mesh(coaxGeo, steelMat);
  coaxMesh.position.set(0.24, 0.04, 0.35);
  gunBarrelMesh.add(coaxMesh);

  const muzzlePoint = new THREE.Object3D();
  muzzlePoint.position.set(0, 0, barrelLength + 0.28);
  gunBarrelMesh.add(muzzlePoint);

  return {
    rootGroup: root,
    hullGroup,
    turretGroup,
    mantletGroup,
    gunBarrelMesh,
    muzzlePoint,
    leftTracks,
    rightTracks,
    leftWheels,
    rightWheels,
    steeringWheels,
    leftTrackTexture,
    rightTrackTexture,
    wheelRadius,
    recoilOffset: 0,
    isDestroyedVisual: false,
  };
}

export function markTankDestroyedVisual(bundle: TankMeshBundle) {
  if (bundle.isDestroyedVisual) return;
  bundle.isDestroyedVisual = true;

  // Slightly collapse hull onto burnt suspension
  bundle.hullGroup.position.y = -0.06;

  const scorchedMats = new Set<THREE.Material>();
  bundle.rootGroup.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of mats) {
      if (!(mat instanceof THREE.MeshStandardMaterial)) continue;
      if (scorchedMats.has(mat)) continue;
      scorchedMats.add(mat);

      const isTrackMap =
        mat.map === bundle.leftTrackTexture || mat.map === bundle.rightTrackTexture;
      if (mat.map && !isTrackMap) {
        mat.map = null;
        mat.needsUpdate = true;
      }

      mat.color.setHex(isTrackMap ? 0x161413 : 0x201d1b);
      mat.roughness = 0.96;
      mat.metalness = 0.12;
      mat.emissive.setHex(0x000000);
      mat.emissiveIntensity = 0;
    }
  });
}

export function disposeTank3D(bundle: TankMeshBundle) {
  bundle.leftTrackTexture.dispose();
  bundle.rightTrackTexture.dispose();
  const disposedMats = new Set<THREE.Material>();
  bundle.rootGroup.traverse((obj) => {
    if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const m of mats) {
        if (m && !disposedMats.has(m)) {
          disposedMats.add(m);
          m.dispose();
        }
      }
    }
  });
}
