/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import {
  ArmorZoneId,
  BattleParticipant,
  BattleRibbon,
  Projectile,
  ShellType,
} from '../types.ts';
import { TankMeshBundle } from './proceduralModels.ts';
import { BattleTerrain } from './terrain.ts';
import { EffectsManager } from './effectsManager.ts';
import { soundEngine } from './audio.ts';

export interface ArmorHitInfo {
  zoneId: ArmorZoneId;
  zoneName: string;
  nominalArmor: number;
  effectiveArmor: number;
  isRicochet: boolean;
  isTrackHit: boolean;
}

export class BallisticsSystem {
  public projectiles: Projectile[] = [];
  public projectileGroup: THREE.Group = new THREE.Group();

  private projectileMeshes: Map<string, THREE.Group> = new Map();
  private tankDecals: Map<string, THREE.Mesh[]> = new Map();

  // Shared tracer & hole geometries to avoid allocation churn
  private readonly sharedHeadGeo = new THREE.CylinderGeometry(0.11, 0.15, 1.8, 8).rotateX(Math.PI / 2);
  private readonly sharedTailGeo = new THREE.CylinderGeometry(0.03, 0.17, 5.2, 8)
    .rotateX(Math.PI / 2)
    .translate(0, 0, -2.8);
  private readonly sharedPenHoleGeo = new THREE.CylinderGeometry(0.15, 0.15, 0.035, 10);
  private readonly sharedRicDentGeo = new THREE.CylinderGeometry(0.11, 0.11, 0.03, 10);
  private readonly sharedPenRimGeo = new THREE.CylinderGeometry(0.23, 0.23, 0.018, 10);
  private readonly sharedRicScarGeo = new THREE.BoxGeometry(0.3, 0.02, 0.08);

  private readonly _raycaster = new THREE.Raycaster();
  private readonly _v1 = new THREE.Vector3();
  private readonly _v2 = new THREE.Vector3();
  private readonly _v3 = new THREE.Vector3();
  private readonly _v4 = new THREE.Vector3();
  private readonly _nMat = new THREE.Matrix3();

  constructor(scene: THREE.Scene) {
    scene.add(this.projectileGroup);
  }

  public spawnProjectile(proj: Projectile) {
    this.projectiles.push(proj);
    this.createProjectileVisual(proj);
  }

  private createProjectileVisual(proj: Projectile) {
    const group = new THREE.Group();
    group.position.set(proj.x, proj.y, proj.z);

    const colorHex =
      proj.shellType === 'APCR' ? 0x38bdf8 : proj.shellType === 'HE' ? 0xf97316 : 0xfacc15;
    const tailHex =
      proj.shellType === 'APCR' ? 0xe0f2fe : proj.shellType === 'HE' ? 0xfef08a : 0xfef9c3;

    const headMat = new THREE.MeshBasicMaterial({ color: tailHex });
    const headMesh = new THREE.Mesh(this.sharedHeadGeo, headMat);
    group.add(headMesh);

    const tailMat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.88,
      depthWrite: false,
    });
    const tailMesh = new THREE.Mesh(this.sharedTailGeo, tailMat);
    group.add(tailMesh);

    const dir = this._v1.set(proj.vx, proj.vy, proj.vz).normalize();
    group.quaternion.setFromUnitVectors(this._v2.set(0, 0, 1), dir);

    this.projectileGroup.add(group);
    this.projectileMeshes.set(proj.id, group);
  }

  private removeProjectileVisual(projId: string) {
    const meshGroup = this.projectileMeshes.get(projId);
    if (meshGroup) {
      this.projectileGroup.remove(meshGroup);
      meshGroup.traverse((child) => {
        if (child instanceof THREE.Mesh) {
          if (Array.isArray(child.material)) child.material.forEach((m) => m.dispose());
          else child.material.dispose();
        }
      });
      this.projectileMeshes.delete(projId);
    }
  }

  public getArmorZoneAtHit(
    target: BattleParticipant,
    hitPoint: THREE.Vector3,
    shotDir: THREE.Vector3,
    worldNormal?: THREE.Vector3,
    hitObject?: THREE.Object3D,
    shellType: ShellType = 'AP',
    bundle?: TankMeshBundle
  ): ArmorHitInfo {
    const def = target.tankDef;
    const installedTurret =
      def.turrets.find((t) => t.id === def.installedTurretId) || def.turrets[0];

    // Convert hit point & normal into hull local frame (+Z forward, +X left, +Y up)
    const dx = hitPoint.x - target.x;
    const dy = hitPoint.y - target.y;
    const dz = hitPoint.z - target.z;

    const cosR = Math.cos(-target.rotationY);
    const sinR = Math.sin(-target.rotationY);
    const localZ = dx * sinR + dz * cosR;

    // Local hit normal in hull space if provided
    let lnX = 0;
    let lnY = 0;
    let lnZ = 1;
    if (worldNormal) {
      lnX = worldNormal.x * cosR - worldNormal.z * sinR;
      lnY = worldNormal.y;
      lnZ = worldNormal.x * sinR + worldNormal.z * cosR;
    }

    // Check if hitObject belongs to turretGroup
    let isOnTurret = false;
    if (hitObject && bundle) {
      let cur: THREE.Object3D | null = hitObject;
      while (cur) {
        if (cur === bundle.turretGroup) {
          isOnTurret = true;
          break;
        }
        cur = cur.parent;
      }
    }

    let zoneId: ArmorZoneId = (hitObject?.userData?.armorZone as ArmorZoneId) || 'upper_glacis';

    // Refine extruded hull / turret side & rear normals so side shots never read as front armor
    if (zoneId === 'upper_glacis' && worldNormal) {
      if (Math.abs(lnX) > 0.65) zoneId = 'hull_side';
      else if (lnZ < -0.55) zoneId = 'hull_rear';
      else if (dy < 0.72 && localZ > def.hullLength * 0.22) zoneId = 'lower_glacis';
    } else if ((zoneId === 'turret_front' || isOnTurret) && zoneId !== 'cupola' && zoneId !== 'mantlet' && worldNormal) {
      // Transform normal into turret's own rotated frame
      const totalTurretYaw = target.rotationY + target.turretRotationY;
      const tCos = Math.cos(-totalTurretYaw);
      const tSin = Math.sin(-totalTurretYaw);
      const tnX = worldNormal.x * tCos - worldNormal.z * tSin;
      const tnZ = worldNormal.x * tSin + worldNormal.z * tCos;
      if (Math.abs(tnX) > 0.62) zoneId = 'turret_side';
      else if (tnZ < -0.52) zoneId = 'turret_rear';
      else zoneId = 'turret_front';
    }

    let zoneName = 'ВЛД (Верхній бронелист)';
    let nominalArmor = def.armorHullFront;
    let isTrackHit = false;

    switch (zoneId) {
      case 'tracks':
        zoneName = 'Гусениці';
        nominalArmor = def.armorTracks || 25;
        isTrackHit = true;
        break;
      case 'lower_glacis':
        zoneName = 'НЛД (Нижній бронелист)';
        nominalArmor = def.armorHullLowerGlacis || Math.round(def.armorHullFront * 0.65);
        break;
      case 'upper_glacis':
        zoneName = 'ВЛД (Верхній бронелист)';
        nominalArmor = def.armorHullFront;
        break;
      case 'hull_side':
        zoneName = 'Борт корпусу';
        nominalArmor = def.armorHullSides;
        break;
      case 'hull_rear':
        zoneName = 'Корма корпусу (Двигун)';
        nominalArmor = def.armorHullRear;
        break;
      case 'mantlet':
        zoneName = 'Маска гармати';
        nominalArmor = def.armorTurretMantlet || Math.round(installedTurret.armorFront * 1.2);
        break;
      case 'cupola':
        zoneName = 'Лючок командира';
        nominalArmor = def.armorCupola || 55;
        break;
      case 'turret_front':
        zoneName = 'Лоб башти';
        nominalArmor = installedTurret.armorFront;
        break;
      case 'turret_side':
        zoneName = 'Борт башти';
        nominalArmor = installedTurret.armorSides;
        break;
      case 'turret_rear':
        zoneName = 'Корма башти';
        nominalArmor = installedTurret.armorRear;
        break;
    }

    // Calculate true impact incidence angle using worldNormal if available
    const norm = worldNormal
      ? this._v3.copy(worldNormal).normalize()
      : this._v3.set(-shotDir.x, 0, -shotDir.z).normalize();
    const rawCos = Math.min(1, Math.abs(shotDir.dot(norm)));

    // Shell normalization (AP 5 deg, APCR 2 deg, HE 0 deg) reduces effective obliquity
    const normBonusDeg = shellType === 'AP' ? 5 : shellType === 'APCR' ? 2 : 0;
    const impactAngleRad = Math.max(0, Math.acos(rawCos) - THREE.MathUtils.degToRad(normBonusDeg));
    const cosTheta = Math.max(0.14, Math.cos(impactAngleRad));

    const effectiveArmor = Math.round(nominalArmor / cosTheta);
    const isRicochet = !isTrackHit && shellType !== 'HE' && rawCos < 0.31; // > ~72 deg

    return {
      zoneId,
      zoneName,
      nominalArmor,
      effectiveArmor,
      isRicochet,
      isTrackHit,
    };
  }

  public update(
    dt: number,
    participants: BattleParticipant[],
    tankMeshes: Map<string, TankMeshBundle>,
    terrain: BattleTerrain,
    effects: EffectsManager,
    playerId: string,
    onPlayerHitStats: (pen: boolean) => void
  ) {
    const gravity = 9.81 * 1.45;

    for (let i = this.projectiles.length - 1; i >= 0; i--) {
      const proj = this.projectiles[i];
      if (!proj.alive) {
        this.removeProjectileVisual(proj.id);
        this.projectiles.splice(i, 1);
        continue;
      }

      if (proj.trail.length < 10) {
        proj.trail.push({ x: proj.x, y: proj.y, z: proj.z });
      } else {
        proj.trail.shift();
        proj.trail.push({ x: proj.x, y: proj.y, z: proj.z });
      }

      const prevPos = this._v1.set(proj.x, proj.y, proj.z);

      proj.vy -= gravity * dt;
      proj.x += proj.vx * dt;
      proj.y += proj.vy * dt;
      proj.z += proj.vz * dt;

      const curPos = this._v2.set(proj.x, proj.y, proj.z);
      const segVec = this._v3.subVectors(curPos, prevPos);
      const segLen = segVec.length();
      const segDir = segLen > 0.0001 ? segVec.clone().divideScalar(segLen) : new THREE.Vector3(0, 0, 1);

      const vis = this.projectileMeshes.get(proj.id);
      if (vis) {
        vis.position.copy(curPos);
        vis.quaternion.setFromUnitVectors(this._v4.set(0, 0, 1), segDir);
      }

      if (Math.random() < 0.72) {
        effects.spawn3DParticle(
          proj.x,
          proj.y,
          proj.z,
          (Math.random() - 0.5) * 0.4,
          0.3,
          (Math.random() - 0.5) * 0.4,
          0xd4d4d8,
          0.22,
          0.55,
          0.26,
          -0.2
        );
      }

      // 1. Continuous segment raycast against enemy tanks
      let hitTank: BattleParticipant | null = null;
      let hitPoint: THREE.Vector3 | null = null;
      let hitNormal: THREE.Vector3 | null = null;
      let hitObject: THREE.Object3D | undefined;
      let bestDist = segLen + 0.55;

      this._raycaster.set(prevPos, segDir);
      this._raycaster.near = 0;
      this._raycaster.far = bestDist;

      for (const tank of participants) {
        if (!tank.isAlive || tank.id === proj.shooterId) continue;
        if (tank.team === proj.shooterTeam) continue;

        const midX = (prevPos.x + curPos.x) * 0.5;
        const midZ = (prevPos.z + curPos.z) * 0.5;
        const broadDist = Math.hypot(midX - tank.x, midZ - tank.z);
        if (broadDist > tank.tankDef.hullLength + segLen * 0.5 + 2.5) continue;

        const bundle = tankMeshes.get(tank.id);
        if (!bundle) continue;

        bundle.rootGroup.updateMatrixWorld(true);
        const hits = this._raycaster.intersectObjects([bundle.hullGroup, bundle.turretGroup], true);

        if (hits.length > 0 && hits[0].distance < bestDist) {
          bestDist = hits[0].distance;
          hitTank = tank;
          hitPoint = hits[0].point.clone();
          hitObject = hits[0].object;
          if (hits[0].face) {
            this._nMat.getNormalMatrix(hits[0].object.matrixWorld);
            hitNormal = hits[0].face.normal.clone().applyMatrix3(this._nMat).normalize();
          } else {
            hitNormal = segDir.clone().negate();
          }
        }
      }

      if (hitTank && hitPoint && hitNormal) {
        proj.x = hitPoint.x;
        proj.y = hitPoint.y;
        proj.z = hitPoint.z;
        proj.alive = false;
        this.processArmorHit(
          proj,
          hitTank,
          hitPoint,
          hitNormal,
          hitObject,
          participants,
          tankMeshes,
          effects,
          playerId,
          onPlayerHitStats
        );
        this.removeProjectileVisual(proj.id);
        this.projectiles.splice(i, 1);
        continue;
      }

      // 2. Terrain impact
      const groundY = terrain.getHeight(proj.x, proj.z);
      if (proj.y <= groundY) {
        proj.alive = false;
        const burstCount = proj.shellType === 'HE' && proj.damage >= 750 ? 20 : 9;
        effects.spawn3DBurst(
          proj.x,
          groundY + 0.2,
          proj.z,
          proj.shellType === 'HE' && proj.damage >= 750 ? 'explosion' : 'dust',
          burstCount
        );
        effects.spawnHitEffect(proj.x, groundY, proj.z, 'explosion', '#f97316');
        if (proj.shellType === 'HE') {
          this.applyHESplashDamage(
            proj,
            proj.x,
            groundY,
            proj.z,
            participants,
            effects,
            playerId,
            onPlayerHitStats
          );
        }
        this.removeProjectileVisual(proj.id);
        this.projectiles.splice(i, 1);
        continue;
      }

      // 3. Rock / Building / Bunker obstacle impact (shells pass through trees/bushes)
      let hitObstacle = false;
      for (const obs of terrain.coverObstacles) {
        if (obs.type === 'tree') continue;
        const obsGroundY = terrain.getHeight(obs.x, obs.z);
        if (proj.y > obsGroundY + obs.height) continue;

        if (obs.shape === 'box' && obs.halfW !== undefined && obs.halfD !== undefined) {
          const rot = obs.rotationY || 0;
          const cosR = Math.cos(-rot);
          const sinR = Math.sin(-rot);
          const dx = proj.x - obs.x;
          const dz = proj.z - obs.z;
          const lx = dx * cosR - dz * sinR;
          const lz = dx * sinR + dz * cosR;
          if (Math.abs(lx) <= obs.halfW && Math.abs(lz) <= obs.halfD) {
            hitObstacle = true;
          }
        } else if (Math.hypot(proj.x - obs.x, proj.z - obs.z) < obs.radius) {
          hitObstacle = true;
        }

        if (hitObstacle) {
          proj.alive = false;
          effects.spawn3DBurst(
            proj.x,
            proj.y,
            proj.z,
            proj.shellType === 'HE' && proj.damage >= 750 ? 'explosion' : 'ricochet',
            proj.shellType === 'HE' ? 14 : 7
          );
          effects.spawnHitEffect(proj.x, proj.y, proj.z, 'ricochet', '#f59e0b');
          if (proj.shellType === 'HE') {
            this.applyHESplashDamage(
              proj,
              proj.x,
              proj.y,
              proj.z,
              participants,
              effects,
              playerId,
              onPlayerHitStats
            );
          } else if (proj.shooterId === playerId) {
            soundEngine.playRicochet();
          }
          break;
        }
      }
      if (hitObstacle) {
        this.removeProjectileVisual(proj.id);
        this.projectiles.splice(i, 1);
        continue;
      }

      // 4. Out of bounds
      if (Math.abs(proj.x) > 650 || Math.abs(proj.z) > 650 || proj.y < -100) {
        proj.alive = false;
        this.removeProjectileVisual(proj.id);
        this.projectiles.splice(i, 1);
      }
    }
  }

  private applyHESplashDamage(
    proj: Projectile,
    hx: number,
    hy: number,
    hz: number,
    participants: BattleParticipant[],
    effects: EffectsManager,
    playerId: string,
    onPlayerHitStats: (pen: boolean) => void,
    excludeTankId?: string
  ) {
    const splashRadius = proj.damage >= 1100 ? 11.5 : proj.damage >= 750 ? 9.0 : 4.8;
    const isShooterPlayer = proj.shooterId === playerId;
    const shooter = participants.find((p) => p.id === proj.shooterId);
    let splashedAny = false;

    for (const target of participants) {
      if (!target.isAlive || target.id === excludeTankId || target.team === proj.shooterTeam) {
        continue;
      }
      const dist = Math.hypot(target.x - hx, target.z - hz);
      if (dist > splashRadius) continue;

      splashedAny = true;
      const falloff = Math.max(0.18, 1 - dist / splashRadius);
      const splashDamage = Math.max(25, Math.round(proj.damage * 0.48 * falloff));

      target.currentHP = Math.max(0, target.currentHP - splashDamage);
      if (shooter) shooter.damageDealt += splashDamage;

      if (dist < splashRadius * 0.55 && !target.tracksDamaged) {
        target.tracksDamaged = true;
        target.tracksRepairTimer = 5.0;
        target.modules.tracks = 'destroyed';
      }

      if (target.baseCapturePoints > 0) {
        target.baseCapturePoints = 0;
        if (isShooterPlayer) effects.addBattleRibbon('defense', 'Захист бази!');
      }

      effects.spawnHitEffect(
        target.x,
        target.y + 1.4,
        target.z,
        'explosion',
        '#f97316',
        splashDamage,
        'ФУГАС (ОСКОЛКИ)'
      );

      if (isShooterPlayer) {
        soundEngine.playPenetration();
        effects.addBattleRibbon('damage', `Сплеш ОФ: -${splashDamage} HP`, splashDamage);
      }

      if (target.currentHP <= 0 && target.isAlive) {
        target.isAlive = false;
        if (shooter) shooter.kills++;
        effects.spawn3DBurst(target.x, target.y + 1.2, target.z, 'explosion', 18);
        soundEngine.playExplosion();
        if (isShooterPlayer) {
          soundEngine.playRadioCue('kill');
          effects.addBattleRibbon('kill', `Знищено (ОФ): ${target.name}`);
        }
      }
    }

    if (splashedAny && isShooterPlayer) {
      onPlayerHitStats(true);
    } else if (isShooterPlayer && proj.damage >= 750) {
      soundEngine.playExplosion();
    }
  }

  private processArmorHit(
    proj: Projectile,
    target: BattleParticipant,
    hitPoint: THREE.Vector3,
    hitNormal: THREE.Vector3,
    hitObject: THREE.Object3D | undefined,
    participants: BattleParticipant[],
    tankMeshes: Map<string, TankMeshBundle>,
    effects: EffectsManager,
    playerId: string,
    onPlayerHitStats: (pen: boolean) => void
  ) {
    const isShooterPlayer = proj.shooterId === playerId;
    const shooter = participants.find((p) => p.id === proj.shooterId);
    const bundle = tankMeshes.get(target.id);

    if (proj.shellType === 'HE' && proj.damage >= 500) {
      this.applyHESplashDamage(
        proj,
        hitPoint.x,
        hitPoint.y,
        hitPoint.z,
        participants,
        effects,
        playerId,
        onPlayerHitStats,
        target.id
      );
    }

    const shotDir = new THREE.Vector3(proj.vx, proj.vy, proj.vz).normalize();
    const zoneInfo = this.getArmorZoneAtHit(
      target,
      hitPoint,
      shotDir,
      hitNormal,
      hitObject,
      proj.shellType,
      bundle
    );

    if (zoneInfo.isTrackHit) {
      target.modules.tracks = 'destroyed';
      if (!target.tracksDamaged) {
        target.tracksDamaged = true;
        target.tracksRepairTimer = 6.0;
        effects.spawnHitEffect(
          hitPoint.x,
          hitPoint.y,
          hitPoint.z,
          'track_break',
          '#fbbf24',
          undefined,
          'ГУСЕНИЦЯ ЗБИТА'
        );
        if (isShooterPlayer) {
          soundEngine.playTrackBreak();
          soundEngine.playRadioCue('track_damaged');
          effects.addBattleRibbon('crit', 'Гусениця збита!');
        }
      }
    }

    if (zoneInfo.isRicochet) {
      if (isShooterPlayer) onPlayerHitStats(false);
      target.damageBlocked += proj.damage;
      if (bundle) this.spawnArmorImpactHole(target.id, bundle, hitPoint, hitNormal, false, hitObject);
      effects.spawn3DBurst(hitPoint.x, hitPoint.y, hitPoint.z, 'ricochet', 9);
      effects.spawnHitEffect(
        hitPoint.x,
        hitPoint.y,
        hitPoint.z,
        'ricochet',
        '#f59e0b',
        undefined,
        `РИКОШЕТ: ${zoneInfo.zoneName}`
      );
      if (isShooterPlayer) {
        soundEngine.playRicochet();
        soundEngine.playRadioCue('ricochet');
        effects.addBattleRibbon('ricochet', `Рикошет (${zoneInfo.zoneName})`);
      }
      return;
    }

    const penRng = 0.85 + Math.random() * 0.3;
    const rolledPen = proj.penetration * penRng;
    const isPenetrated = proj.shellType === 'HE' || rolledPen >= zoneInfo.effectiveArmor;

    if (isShooterPlayer) onPlayerHitStats(isPenetrated);

    if (isPenetrated) {
      const dmgRng = 0.85 + Math.random() * 0.3;
      let finalDamage = Math.round(proj.damage * dmgRng);
      if (proj.shellType === 'HE' && rolledPen < zoneInfo.effectiveArmor) {
        finalDamage = Math.round(finalDamage * 0.45);
      }

      target.currentHP = Math.max(0, target.currentHP - finalDamage);

      if (bundle) this.spawnArmorImpactHole(target.id, bundle, hitPoint, hitNormal, true, hitObject);
      effects.spawn3DBurst(hitPoint.x, hitPoint.y, hitPoint.z, 'penetration', 11);

      const detonated = this.rollInternalModuleAndCrewDamage(
        target,
        zoneInfo.zoneId,
        isShooterPlayer,
        effects,
        shooter
      );

      if (target.baseCapturePoints > 0) {
        target.baseCapturePoints = 0;
        if (isShooterPlayer) {
          effects.addBattleRibbon('defense', 'Захист бази!');
        }
      }

      if (shooter) shooter.damageDealt += finalDamage;

      if (isShooterPlayer) {
        soundEngine.playPenetration();
        soundEngine.playRadioCue('penetration');
        effects.addBattleRibbon('damage', `${zoneInfo.zoneName}: -${finalDamage} HP`, finalDamage);
      }

      effects.spawnHitEffect(
        hitPoint.x,
        hitPoint.y,
        hitPoint.z,
        'penetration',
        '#ef4444',
        finalDamage,
        zoneInfo.zoneName
      );

      if (target.currentHP <= 0 && target.isAlive) {
        target.isAlive = false;
        if (shooter) shooter.kills++;
        effects.spawn3DBurst(target.x, target.y + 1.2, target.z, 'explosion', detonated ? 24 : 16);
        effects.spawnHitEffect(target.x, target.y + 1, target.z, 'explosion', '#dc2626');
        soundEngine.playExplosion();

        if (isShooterPlayer) {
          soundEngine.playRadioCue('kill');
          effects.addBattleRibbon('kill', `Знищено: ${target.name}`);
        }
      }
    } else {
      target.damageBlocked += proj.damage;
      if (bundle) this.spawnArmorImpactHole(target.id, bundle, hitPoint, hitNormal, false, hitObject);
      effects.spawn3DBurst(hitPoint.x, hitPoint.y, hitPoint.z, 'ricochet', 7);
      effects.spawnHitEffect(
        hitPoint.x,
        hitPoint.y,
        hitPoint.z,
        'ricochet',
        '#94a3b8',
        undefined,
        `НЕ ПРОБИТО: ${zoneInfo.zoneName}`
      );
      if (isShooterPlayer) {
        soundEngine.playRicochet();
        soundEngine.playRadioCue('ricochet');
        effects.addBattleRibbon('ricochet', `Не пробито: ${zoneInfo.zoneName}`);
      }
    }
  }

  private rollInternalModuleAndCrewDamage(
    target: BattleParticipant,
    zoneId: ArmorZoneId,
    isShooterPlayer: boolean,
    effects: EffectsManager,
    shooter?: BattleParticipant
  ): boolean {
    let ammoRackDetonated = false;
    const reportCrit = (label: string, type: BattleRibbon['type'] = 'crit') => {
      if (isShooterPlayer || target.isPlayer) {
        effects.addBattleRibbon(type, label);
      }
    };

    const r = Math.random();

    if (zoneId === 'hull_rear') {
      if (r < 0.55) {
        target.modules.engine = target.modules.engine === 'damaged' ? 'destroyed' : 'damaged';
        target.engineDamaged = true;
        reportCrit(target.isPlayer ? 'Двигун пошкоджено!' : 'Крит: Двигун!');
      } else {
        target.modules.fuelTank = 'damaged';
        reportCrit(target.isPlayer ? 'Паливний бак пробито!' : 'Крит: Паливний бак!');
      }
      if (!target.isOnFire && Math.random() < 0.36) {
        target.isOnFire = true;
        target.fireTimer = 5.0;
        reportCrit(target.isPlayer ? 'ПОЖЕЖА В ТАНКУ! [6]' : 'Ворог горить!', 'fire');
      }
    } else if (zoneId === 'hull_side' || zoneId === 'turret_side' || zoneId === 'turret_rear') {
      if (r < 0.42) {
        if (target.modules.ammoRack === 'damaged' && Math.random() < 0.55) {
          ammoRackDetonated = true;
        } else {
          target.modules.ammoRack = 'damaged';
          reportCrit(target.isPlayer ? 'Боєукладка пошкоджена!' : 'Крит: Боєукладка!');
        }
      } else if (r < 0.65 && zoneId === 'hull_side') {
        target.modules.fuelTank = 'damaged';
        if (!target.isOnFire && Math.random() < 0.28) {
          target.isOnFire = true;
          target.fireTimer = 5.0;
          reportCrit(target.isPlayer ? 'ПОЖЕЖА В ТАНКУ! [6]' : 'Ворог горить!', 'fire');
        }
      } else if ((zoneId === 'turret_side' || zoneId === 'turret_rear') && r < 0.85) {
        target.crew.loader = 'injured';
        reportCrit(target.isPlayer ? 'Заряджаючий контужений! [5]' : 'Крит: Заряджаючий!');
      }
    } else if (zoneId === 'mantlet' || zoneId === 'turret_front') {
      if (r < 0.35) {
        target.modules.gun = 'damaged';
        target.gunDamaged = true;
        reportCrit(target.isPlayer ? 'Гармата пошкоджена!' : 'Крит: Гармата!');
      } else if (r < 0.6) {
        target.modules.turretRing = 'damaged';
        reportCrit(target.isPlayer ? 'Поворот башти заклинило!' : 'Крит: Механізм башти!');
      } else if (r < 0.82) {
        target.crew.gunner = 'injured';
        reportCrit(target.isPlayer ? 'Навідник поранений! [5]' : 'Крит: Навідник!');
      }
    } else if (zoneId === 'cupola') {
      if (r < 0.55) {
        target.crew.commander = 'injured';
        reportCrit(target.isPlayer ? 'Командир поранений! [5]' : 'Крит: Командир!');
      } else {
        target.modules.optics = 'damaged';
        reportCrit(target.isPlayer ? 'Прилади спостереження розбиті!' : 'Крит: Триплекси!');
      }
    } else if (zoneId === 'upper_glacis' || zoneId === 'lower_glacis') {
      if (r < 0.38) {
        target.crew.driver = 'injured';
        reportCrit(target.isPlayer ? 'Мехвод поранений! [5]' : 'Крит: Мехвод!');
      } else if (r < 0.58) {
        target.modules.engine = 'damaged';
        target.engineDamaged = true;
        reportCrit(target.isPlayer ? 'Двигун зачеплено!' : 'Крит: Двигун!');
      } else if (r < 0.72) {
        if (target.modules.ammoRack === 'damaged' && Math.random() < 0.35) {
          ammoRackDetonated = true;
        } else {
          target.modules.ammoRack = 'damaged';
        }
      }
    }

    if (ammoRackDetonated) {
      target.ammoRackDetonated = true;
      const bonusDmg = target.currentHP;
      if (shooter) shooter.damageDealt += bonusDmg;
      target.currentHP = 0;
      if (isShooterPlayer) {
        effects.addBattleRibbon('ammo_rack', `БОЄУКЛАДКА! -${bonusDmg} HP`, bonusDmg);
      } else if (target.isPlayer) {
        effects.addBattleRibbon('ammo_rack', 'ВИБУХ БОЄУКЛАДКИ!');
      }
    }

    return ammoRackDetonated;
  }

  private spawnArmorImpactHole(
    targetId: string,
    bundle: TankMeshBundle,
    worldPoint: THREE.Vector3,
    worldNormal: THREE.Vector3,
    isPenetrated: boolean,
    hitObject?: THREE.Object3D
  ) {
    bundle.rootGroup.updateMatrixWorld(true);

    let attachToTurret = false;
    let cur: THREE.Object3D | null | undefined = hitObject;
    while (cur) {
      if (cur === bundle.turretGroup) {
        attachToTurret = true;
        break;
      }
      cur = cur.parent;
    }

    const parentGroup = attachToTurret ? bundle.turretGroup : bundle.hullGroup;

    const localPos = parentGroup.worldToLocal(worldPoint.clone());
    const worldPointPlusNormal = worldPoint.clone().add(worldNormal);
    const localPlusNormal = parentGroup.worldToLocal(worldPointPlusNormal);
    const localNormal = localPlusNormal.sub(localPos).normalize();
    if (localNormal.lengthSq() < 0.01) localNormal.set(0, 1, 0);

    localPos.addScaledVector(localNormal, 0.03);

    const holeMesh = new THREE.Mesh(
      isPenetrated ? this.sharedPenHoleGeo : this.sharedRicDentGeo,
      new THREE.MeshBasicMaterial({
        color: isPenetrated ? 0x09090b : 0x94a3b8,
        polygonOffset: true,
        polygonOffsetFactor: -2,
      })
    );
    holeMesh.position.copy(localPos);
    holeMesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), localNormal);

    const rimMesh = new THREE.Mesh(
      isPenetrated ? this.sharedPenRimGeo : this.sharedRicScarGeo,
      new THREE.MeshBasicMaterial({
        color: isPenetrated ? 0xea580c : 0x334155,
        polygonOffset: true,
        polygonOffsetFactor: -1,
      })
    );
    rimMesh.position.set(0, -0.005, 0);
    holeMesh.add(rimMesh);

    parentGroup.add(holeMesh);

    const list = this.tankDecals.get(targetId) || [];
    list.push(holeMesh);
    if (list.length > 16) {
      const oldest = list.shift();
      if (oldest && oldest.parent) {
        oldest.parent.remove(oldest);
        oldest.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            (c.material as THREE.Material).dispose();
          }
        });
      }
    }
    this.tankDecals.set(targetId, list);
  }

  public dispose() {
    for (const id of Array.from(this.projectileMeshes.keys())) {
      this.removeProjectileVisual(id);
    }
    for (const list of this.tankDecals.values()) {
      for (const m of list) {
        if (m.parent) m.parent.remove(m);
        m.traverse((c) => {
          if (c instanceof THREE.Mesh) {
            (c.material as THREE.Material).dispose();
          }
        });
      }
    }
    this.tankDecals.clear();
    this.sharedHeadGeo.dispose();
    this.sharedTailGeo.dispose();
    this.sharedPenHoleGeo.dispose();
    this.sharedRicDentGeo.dispose();
    this.sharedPenRimGeo.dispose();
    this.sharedRicScarGeo.dispose();
  }
}
