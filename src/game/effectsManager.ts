/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import { BattleRibbon, HitEffect } from '../types.ts';

interface ActiveParticle {
  mesh: THREE.Mesh;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  gravity: number;
  scaleStart: number;
  scaleEnd: number;
}

export class EffectsManager {
  public effectsGroup: THREE.Group = new THREE.Group();
  public hitEffects: HitEffect[] = [];
  public battleRibbons: BattleRibbon[] = [];

  private activeParticles: ActiveParticle[] = [];
  private sharedParticleGeo: THREE.BufferGeometry = new THREE.DodecahedronGeometry(0.42, 0);

  constructor(scene: THREE.Scene) {
    scene.add(this.effectsGroup);
  }

  public spawn3DParticle(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    colorHex: number,
    scaleStart: number,
    scaleEnd: number,
    maxLife: number,
    gravity: number
  ) {
    if (this.activeParticles.length > 240) {
      const oldest = this.activeParticles.shift();
      if (oldest) {
        this.effectsGroup.remove(oldest.mesh);
        (oldest.mesh.material as THREE.Material).dispose();
      }
    }

    const mat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.9,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(this.sharedParticleGeo, mat);
    mesh.position.set(x, y, z);
    mesh.scale.setScalar(scaleStart);
    this.effectsGroup.add(mesh);

    this.activeParticles.push({
      mesh,
      vx,
      vy,
      vz,
      life: 0,
      maxLife,
      gravity,
      scaleStart,
      scaleEnd,
    });
  }

  public spawn3DBurst(
    x: number,
    y: number,
    z: number,
    kind: 'muzzle' | 'penetration' | 'ricochet' | 'explosion' | 'dust',
    count: number
  ) {
    for (let i = 0; i < count; i++) {
      const speed =
        kind === 'ricochet' ? 14 : kind === 'explosion' ? 11 : kind === 'muzzle' ? 7 : 5;
      const vx = (Math.random() - 0.5) * speed * 2;
      const vy = Math.random() * speed * 1.1 + (kind === 'dust' ? 1.4 : 0.8);
      const vz = (Math.random() - 0.5) * speed * 2;

      let color = 0xf59e0b;
      let scaleStart = 0.5;
      let scaleEnd = 1.6;
      let maxLife = 0.45;
      let grav = 8.0;

      if (kind === 'muzzle') {
        color = i % 2 === 0 ? 0xfbbf24 : 0x78716c;
        scaleStart = i % 2 === 0 ? 0.65 : 0.9;
        scaleEnd = i % 2 === 0 ? 0.2 : 2.2;
        maxLife = i % 2 === 0 ? 0.22 : 0.65;
        grav = -1.5;
      } else if (kind === 'ricochet') {
        color = i % 2 === 0 ? 0xfef08a : 0xf97316;
        scaleStart = 0.35;
        scaleEnd = 0.05;
        maxLife = 0.35 + Math.random() * 0.2;
        grav = 16.0;
      } else if (kind === 'penetration') {
        color = i % 3 === 0 ? 0xef4444 : i % 3 === 1 ? 0xfbbf24 : 0x262626;
        scaleStart = 0.55;
        scaleEnd = 1.4;
        maxLife = 0.55 + Math.random() * 0.25;
        grav = 4.0;
      } else if (kind === 'explosion') {
        color = i % 3 === 0 ? 0xf97316 : i % 3 === 1 ? 0xfacc15 : 0x1f2937;
        scaleStart = 1.1;
        scaleEnd = 3.2;
        maxLife = 0.75 + Math.random() * 0.4;
        grav = -2.0;
      } else if (kind === 'dust') {
        color = 0x78716c;
        scaleStart = 0.65;
        scaleEnd = 1.9;
        maxLife = 0.52;
        grav = 1.4;
      }

      this.spawn3DParticle(x, y, z, vx, vy, vz, color, scaleStart, scaleEnd, maxLife, grav);
    }
  }

  public spawnHitEffect(
    x: number,
    y: number,
    z: number,
    type: 'penetration' | 'ricochet' | 'explosion' | 'track_break',
    color: string,
    damageNumber?: number,
    text?: string
  ) {
    this.hitEffects.push({
      id: `fx_${Date.now()}_${Math.random()}`,
      x,
      y,
      z,
      type,
      color,
      life: 0,
      maxLife: 1.2,
      damageNumber,
      text,
    });
  }

  public addBattleRibbon(type: BattleRibbon['type'], title: string, value?: number) {
    this.battleRibbons.unshift({
      id: `ribbon_${Date.now()}_${Math.random()}`,
      type,
      title,
      value,
      timestamp: Date.now(),
    });
    if (this.battleRibbons.length > 5) {
      this.battleRibbons.pop();
    }
  }

  public update(dt: number) {
    for (let i = this.hitEffects.length - 1; i >= 0; i--) {
      const fx = this.hitEffects[i];
      fx.life += dt;
      if (fx.life >= fx.maxLife) {
        this.hitEffects.splice(i, 1);
      }
    }

    for (let i = this.activeParticles.length - 1; i >= 0; i--) {
      const p = this.activeParticles[i];
      p.life += dt;
      if (p.life >= p.maxLife) {
        this.effectsGroup.remove(p.mesh);
        (p.mesh.material as THREE.Material).dispose();
        this.activeParticles.splice(i, 1);
        continue;
      }
      p.vy -= p.gravity * dt;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      const t = p.life / p.maxLife;
      p.mesh.scale.setScalar(THREE.MathUtils.lerp(p.scaleStart, p.scaleEnd, t));
      (p.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - t);
    }

    const now = Date.now();
    for (let i = this.battleRibbons.length - 1; i >= 0; i--) {
      if (now - this.battleRibbons[i].timestamp > 4500) {
        this.battleRibbons.splice(i, 1);
      }
    }
  }

  public dispose() {
    for (const p of this.activeParticles) {
      this.effectsGroup.remove(p.mesh);
      (p.mesh.material as THREE.Material).dispose();
    }
    this.activeParticles = [];
    this.sharedParticleGeo.dispose();
  }
}
