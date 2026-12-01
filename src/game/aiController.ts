/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import { BattleParticipant, MapData, Projectile } from '../types.ts';
import { TankMeshBundle } from './proceduralModels.ts';
import { BattleTerrain } from './terrain.ts';
import { EffectsManager } from './effectsManager.ts';
import { BallisticsSystem } from './ballistics.ts';
import {
  checkObstaclePointCollision,
  PhysicsCallbacks,
  stepTankDrivePhysics,
} from './tankPhysics.ts';

const _muzzlePos = new THREE.Vector3();
const _targetCenter = new THREE.Vector3();
const _localAim = new THREE.Vector3();
const _fireDir = new THREE.Vector3();

function isBlockedBySolidObstacle(
  x1: number,
  y1: number,
  z1: number,
  x2: number,
  y2: number,
  z2: number,
  terrain: BattleTerrain
): boolean {
  const dx = x2 - x1;
  const dz = z2 - z1;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1) return false;

  for (const obs of terrain.coverObstacles) {
    if (obs.type === 'tree') continue;
    const t = THREE.MathUtils.clamp(((obs.x - x1) * dx + (obs.z - z1) * dz) / lenSq, 0, 1);
    if (t <= 0.05 || t >= 0.95) continue;

    const closestX = x1 + dx * t;
    const closestZ = z1 + dz * t;
    const lineY = THREE.MathUtils.lerp(y1, y2, t);
    const obsTopY = terrain.getHeight(obs.x, obs.z) + obs.height;
    if (lineY > obsTopY + 0.3) continue;

    const hitRad = obs.shape === 'box' ? Math.max(obs.halfW || 3, obs.halfD || 3) * 0.85 : obs.radius;
    if (Math.hypot(closestX - obs.x, closestZ - obs.z) < hitRad) {
      return true;
    }
  }
  return false;
}

function hasClearShot(
  bot: BattleParticipant,
  target: BattleParticipant,
  terrain: BattleTerrain
): boolean {
  const dx = target.x - bot.x;
  const dz = target.z - bot.z;
  const dist = Math.hypot(dx, dz);
  const maxDirectRange = bot.aiRole === 'sniper' ? 395 : 340;
  if (dist > maxDirectRange) return false;
  if (dist < 4) return true;

  // Check terrain ridge blocking midpoints
  const steps = 6;
  for (let s = 1; s < steps; s++) {
    const t = s / steps;
    const px = bot.x + dx * t;
    const pz = bot.z + dz * t;
    const lineY = THREE.MathUtils.lerp(bot.y + 1.8, target.y + 1.3, t);
    const groundY = terrain.getHeight(px, pz);
    if (groundY > lineY + 1.4) {
      return false;
    }
  }

  return !isBlockedBySolidObstacle(
    bot.x,
    bot.y + 1.8,
    bot.z,
    target.x,
    target.y + 1.3,
    target.z,
    terrain
  );
}

export function updateBotAI(
  dt: number,
  participants: BattleParticipant[],
  tankMeshes: Map<string, TankMeshBundle>,
  terrain: BattleTerrain,
  mapData: MapData,
  effects: EffectsManager,
  ballistics: BallisticsSystem,
  physicsCallbacks: PhysicsCallbacks
) {
  const nowSec = performance.now() * 0.001;
  const greenTactical = terrain.getTacticalPoints('green');
  const redTactical = terrain.getTacticalPoints('red');

  for (let idx = 0; idx < participants.length; idx++) {
    const bot = participants[idx];
    if (bot.isPlayer || !bot.isAlive) continue;

    const meshBundle = tankMeshes.get(bot.id);
    if (!meshBundle) continue;

    const botDef = bot.tankDef;
    const gun = botDef.guns.find((g) => g.id === botDef.installedGunId) || botDef.guns[0];
    const isSPG = bot.aiRole === 'spg' || botDef.tankClass === 'spg';

    // Reload tick (affected by Ammo Rack & Loader)
    let reloadDur = gun.reloadTime;
    if (bot.modules.ammoRack === 'damaged') reloadDur *= 1.65;
    if (bot.crew.loader === 'injured') reloadDur *= 1.4;
    if (bot.reloadProgress < 1.0) {
      bot.reloadProgress = Math.min(1.0, bot.reloadProgress + dt / reloadDur);
    }

    const tactical = bot.team === 'green' ? greenTactical : redTactical;
    const homeBase = bot.team === 'green' ? mapData.greenBase : mapData.redBase;
    const enemyBase = bot.team === 'green' ? mapData.redBase : mapData.greenBase;
    const lane = bot.aiLane || 'center';

    // Select spotted target prioritizing clear LOS (or highest threat/damage opportunity for SPG)
    let bestTarget: BattleParticipant | null = null;
    let bestScore = Infinity;
    let minTargetDist = Infinity;

    for (const candidate of participants) {
      if (!candidate.isAlive || candidate.team === bot.team) continue;
      if (!candidate.isSpotted) continue;

      const dist = Math.hypot(candidate.x - bot.x, candidate.z - bot.z);
      if (isSPG) {
        if (dist > 780) continue;
        // SPG prefers slower heavy targets / low HP finishers
        const speedPenalty = Math.abs(candidate.speed) * 14;
        const score = dist * 0.35 + speedPenalty + candidate.currentHP * 0.08;
        if (score < bestScore) {
          bestScore = score;
          minTargetDist = dist;
          bestTarget = candidate;
        }
      } else {
        const clear = hasClearShot(bot, candidate, terrain);
        const hpRatio = candidate.currentHP / Math.max(1, candidate.maxHP);
        const score = (clear ? dist : dist + 185) + hpRatio * 45;
        if (score < bestScore) {
          bestScore = score;
          minTargetDist = dist;
          bestTarget = candidate;
        }
      }
    }

    bot.aiTargetId = bestTarget ? bestTarget.id : null;
    const hpRatio = bot.currentHP / Math.max(1, bot.maxHP);
    if (hpRatio < 0.32 && !isSPG) {
      bot.aiRetreating = true;
    } else if (hpRatio > 0.5) {
      bot.aiRetreating = false;
    }

    // Choose lane anchor position from map tactical network
    const botSeed = bot.id.charCodeAt(bot.id.length - 1) + idx * 7;
    const findSpot = (list: Array<{ x: number; z: number; lane: string }>) =>
      list.find((s) => s.lane === lane) || list[botSeed % list.length];

    let targetNavX = enemyBase.x;
    let targetNavZ = enemyBase.z;
    let holdPosition = false;
    let angleHullForArmor = false;
    let reversePeekThrottle = 0;

    if (isSPG) {
      const nest = findSpot(tactical.artyNests);
      const distToNest = Math.hypot(nest.x - bot.x, nest.z - bot.z);
      if (bestTarget && minTargetDist < 140) {
        // Enemy flanker broke through! Evade toward far corner of base
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = bot.x + Math.sin(awayAngle) * 120;
        targetNavZ = bot.z + Math.cos(awayAngle) * 120;
      } else if (distToNest > 12) {
        targetNavX = nest.x;
        targetNavZ = nest.z;
      } else {
        holdPosition = true;
        if (bestTarget) {
          targetNavX = bestTarget.x;
          targetNavZ = bestTarget.z;
        } else {
          targetNavX = enemyBase.x;
          targetNavZ = enemyBase.z;
        }
      }
    } else if (bot.aiRole === 'sniper') {
      const bushSpot = findSpot(tactical.sniperSpots);
      const distToBush = Math.hypot(bushSpot.x - bot.x, bushSpot.z - bot.z);

      if (bestTarget && minTargetDist < 110) {
        // Enemy too close — pull back behind sniper line
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = bot.x + Math.sin(awayAngle) * 95;
        targetNavZ = bot.z + Math.cos(awayAngle) * 95;
      } else if (distToBush > 10 && (!bestTarget || !hasClearShot(bot, bestTarget, terrain))) {
        targetNavX = bushSpot.x;
        targetNavZ = bushSpot.z;
      } else if (bestTarget && hasClearShot(bot, bestTarget, terrain)) {
        // Sit concealed inside sniper bush!
        holdPosition = true;
        targetNavX = bestTarget.x;
        targetNavZ = bestTarget.z;
      } else {
        targetNavX = bushSpot.x;
        targetNavZ = bushSpot.z;
      }
    } else if (bot.aiRole === 'scout') {
      const scoutSpot = findSpot(tactical.scoutSpots);
      if (bot.aiRetreating) {
        targetNavX = homeBase.x;
        targetNavZ = homeBase.z;
      } else if (bestTarget && minTargetDist < 210) {
        // Evasive high-speed weaving orbit for active scouting
        const sideSign = botSeed % 2 === 0 ? 1 : -1;
        const weave = Math.sin(nowSec * 1.35 + botSeed) * 0.45;
        const orbitAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + sideSign * 1.15 + weave;
        targetNavX = bot.x + Math.sin(orbitAngle) * 75;
        targetNavZ = bot.z + Math.cos(orbitAngle) * 75;
      } else {
        targetNavX = scoutSpot.x + Math.sin(nowSec * 0.6 + botSeed) * 28;
        targetNavZ = scoutSpot.z + Math.cos(nowSec * 0.6 + botSeed) * 28;
      }
    } else {
      // Brawler (Heavy) & Flanker (Medium)
      const laneSpot = findSpot(tactical.brawlSpots);
      const distToSpot = Math.hypot(laneSpot.x - bot.x, laneSpot.z - bot.z);

      if (bot.aiRetreating && bestTarget && minTargetDist < 150) {
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = homeBase.x * 0.4 + (bot.x + Math.sin(awayAngle) * 80) * 0.6;
        targetNavZ = homeBase.z * 0.4 + (bot.z + Math.cos(awayAngle) * 80) * 0.6;
        angleHullForArmor = true;
      } else if (bestTarget && hasClearShot(bot, bestTarget, terrain)) {
        if (bot.aiRole === 'brawler') {
          if (minTargetDist < 75) {
            // Peak-and-angle armor ("танкувати" бортом/ромбом ~32 deg!)
            angleHullForArmor = true;
            if (bot.reloadProgress < 0.68) {
              reversePeekThrottle = -0.42;
            } else if (minTargetDist > 42) {
              reversePeekThrottle = 0.38;
            } else {
              holdPosition = true;
            }
            targetNavX = bestTarget.x;
            targetNavZ = bestTarget.z;
          } else {
            // Advance along flank lane toward target
            targetNavX = bestTarget.x * 0.65 + laneSpot.x * 0.35;
            targetNavZ = bestTarget.z * 0.65 + laneSpot.z * 0.35;
          }
        } else {
          // Medium flanker circles wide around heavy engagements
          const flankDir = botSeed % 2 === 0 ? 1 : -1;
          const flankAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + flankDir * 0.65;
          if (minTargetDist < 55) {
            targetNavX = bot.x + Math.sin(flankAngle) * 65;
            targetNavZ = bot.z + Math.cos(flankAngle) * 65;
          } else {
            targetNavX = bestTarget.x * 0.55 + (bestTarget.x + Math.sin(flankAngle) * 55) * 0.45;
            targetNavZ = bestTarget.z * 0.55 + (bestTarget.z + Math.cos(flankAngle) * 55) * 0.45;
          }
        }
      } else if (bestTarget && !hasClearShot(bot, bestTarget, terrain)) {
        // Maneuver toward lane position or around blocking building/hill to get a clear shot
        const approachAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + (botSeed % 2 === 0 ? 0.48 : -0.48);
        targetNavX = distToSpot > 65 ? laneSpot.x : bot.x + Math.sin(approachAngle) * 60;
        targetNavZ = distToSpot > 65 ? laneSpot.z : bot.z + Math.cos(approachAngle) * 60;
      } else {
        // Early battle march: take tactical lane cover first, then push enemy base
        if (distToSpot > 24 && Math.hypot(bot.x - homeBase.x, bot.z - homeBase.z) < 360) {
          targetNavX = laneSpot.x;
          targetNavZ = laneSpot.z;
        } else {
          const laneSpread = lane === 'left' ? -75 : lane === 'right' ? 75 : 0;
          targetNavX = enemyBase.x + laneSpread;
          targetNavZ = enemyBase.z;
        }
      }
    }

    // Clamp target within playable arena
    targetNavX = THREE.MathUtils.clamp(targetNavX, -455, 455);
    targetNavZ = THREE.MathUtils.clamp(targetNavZ, -455, 455);

    // Friendly Anti-Clumping Separation Force (keeps allied bots spread >= 15m apart!)
    let sepX = 0;
    let sepZ = 0;
    if (!holdPosition) {
      for (const ally of participants) {
        if (ally === bot || !ally.isAlive || ally.team !== bot.team) continue;
        const dx = bot.x - ally.x;
        const dz = bot.z - ally.z;
        const d = Math.hypot(dx, dz);
        if (d > 0.01 && d < 16.5) {
          const push = ((16.5 - d) / 16.5) * 32;
          sepX += (dx / d) * push;
          sepZ += (dz / d) * push;
        }
      }
    }

    const navDirX = targetNavX - bot.x + sepX;
    const navDirZ = targetNavZ - bot.z + sepZ;

    // Desired hull orientation (Brawlers angle ~32 deg = 0.56 rad for armor deflection!)
    let desiredAngle = Math.atan2(navDirX, navDirZ);
    if (angleHullForArmor && bestTarget) {
      const diamondSign = botSeed % 2 === 0 ? 1 : -1;
      desiredAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + diamondSign * 0.56;
    }

    let angleDiff = desiredAngle - bot.rotationY;
    while (angleDiff > Math.PI) angleDiff -= Math.PI * 2;
    while (angleDiff < -Math.PI) angleDiff += Math.PI * 2;

    let steerInput = THREE.MathUtils.clamp(angleDiff * 2.1, -1, 1);
    let throttleInput = Math.abs(angleDiff) < 0.85 ? 0.92 : 0.28;

    if (holdPosition) {
      throttleInput = 0;
      if (isSPG || botDef.tankClass === 'destroyer') {
        // Keep casemate/SPG hull aligned within gun arc
        steerInput = Math.abs(angleDiff) > 0.22 ? THREE.MathUtils.clamp(angleDiff * 2.0, -1, 1) : 0;
      } else {
        steerInput = 0;
      }
    } else if (reversePeekThrottle !== 0) {
      throttleInput = reversePeekThrottle;
    } else {
      // 3-Feeler Obstacle Avoidance (houses, hangars, bunkers, rocks)
      const botRadius = botDef.hullWidth * 0.64;
      const aheadDist = 10.5;
      const probeAheadX = bot.x + Math.sin(bot.rotationY) * aheadDist;
      const probeAheadZ = bot.z + Math.cos(bot.rotationY) * aheadDist;

      if (checkObstaclePointCollision(probeAheadX, probeAheadZ, botRadius, terrain)) {
        const leftAngle = bot.rotationY + 0.72;
        const rightAngle = bot.rotationY - 0.72;
        const leftBlocked = checkObstaclePointCollision(
          bot.x + Math.sin(leftAngle) * aheadDist,
          bot.z + Math.cos(leftAngle) * aheadDist,
          botRadius,
          terrain
        );
        const rightBlocked = checkObstaclePointCollision(
          bot.x + Math.sin(rightAngle) * aheadDist,
          bot.z + Math.cos(rightAngle) * aheadDist,
          botRadius,
          terrain
        );

        if (!leftBlocked && rightBlocked) {
          steerInput = 1;
          throttleInput = 0.55;
        } else if (!rightBlocked && leftBlocked) {
          steerInput = -1;
          throttleInput = 0.55;
        } else {
          steerInput = angleDiff >= 0 ? 1 : -1;
          throttleInput = leftBlocked && rightBlocked ? -0.45 : 0.45;
        }
      }
    }

    stepTankDrivePhysics(bot, throttleInput, steerInput, false, terrain, physicsCallbacks, dt);

    // Turret traverse & slope-compensated gun elevation (plus indirect-fire ballistics for SPG)
    if (bestTarget) {
      const targetWorldAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z);
      let turretRelativeAngle = targetWorldAngle - bot.rotationY;
      while (turretRelativeAngle > Math.PI) turretRelativeAngle -= Math.PI * 2;
      while (turretRelativeAngle < -Math.PI) turretRelativeAngle += Math.PI * 2;

      if (botDef.tankClass === 'destroyer') {
        turretRelativeAngle = THREE.MathUtils.clamp(turretRelativeAngle, -0.32, 0.32);
      } else if (isSPG) {
        turretRelativeAngle = THREE.MathUtils.clamp(turretRelativeAngle, -0.55, 0.55);
      }

      const installedTurret =
        botDef.turrets.find((t) => t.id === botDef.installedTurretId) || botDef.turrets[0];
      const turretMult = bot.modules.turretRing === 'damaged' ? 0.45 : 1.0;
      const turretTurnSpeed =
        THREE.MathUtils.degToRad(installedTurret.traverseSpeed || 32) * turretMult * dt;
      const diff = turretRelativeAngle - bot.turretRotationY;
      if (Math.abs(diff) > 0.02) {
        bot.turretRotationY += Math.sign(diff) * Math.min(Math.abs(diff), turretTurnSpeed);
      }

      meshBundle.rootGroup.position.set(bot.x, bot.y, bot.z);
      meshBundle.rootGroup.rotation.set(bot.pitch, bot.rotationY, bot.roll, 'YXZ');
      meshBundle.turretGroup.rotation.y = bot.turretRotationY;
      meshBundle.rootGroup.updateMatrixWorld(true);

      _targetCenter.set(bestTarget.x, bestTarget.y + 1.15, bestTarget.z);
      meshBundle.turretGroup.worldToLocal(_localAim.copy(_targetCenter));

      const dy = _localAim.y - meshBundle.mantletGroup.position.y;
      const dz = _localAim.z - meshBundle.mantletGroup.position.z;
      const dx = _localAim.x - meshBundle.mantletGroup.position.x;
      const horizDist = Math.max(1.0, Math.hypot(dx, dz));

      let desiredRotX = -Math.atan2(dy, horizDist);
      if (isSPG) {
        const g = 9.81 * 1.45;
        const v = 118;
        const v2 = v * v;
        const disc = v2 * v2 - g * (g * horizDist * horizDist + 2 * dy * v2);
        if (disc >= 0) {
          desiredRotX = -Math.atan((v2 - Math.sqrt(disc)) / (g * horizDist));
        } else {
          desiredRotX = -THREE.MathUtils.degToRad(45);
        }
      }

      const minRotX = -THREE.MathUtils.degToRad(botDef.gunElevationDeg || 22);
      const maxRotX = THREE.MathUtils.degToRad(botDef.gunDepressionDeg || 8);
      const clampedRotX = THREE.MathUtils.clamp(desiredRotX, minRotX, maxRotX);
      bot.gunElevation = THREE.MathUtils.damp(bot.gunElevation, clampedRotX, 12, dt);

      const ubnOk = Math.abs(desiredRotX - clampedRotX) < 0.08;
      const canShoot = isSPG
        ? Math.abs(diff) < 0.14 && ubnOk && minTargetDist > 60 && minTargetDist < 780
        : Math.abs(diff) < 0.12 &&
          ubnOk &&
          minTargetDist < (bot.aiRole === 'sniper' ? 385 : 320) &&
          hasClearShot(bot, bestTarget, terrain);

      if (bot.reloadProgress >= 1.0 && canShoot) {
        fireBotGun(bot, bestTarget, meshBundle, effects, ballistics, isSPG);
      }
    }
  }
}

function fireBotGun(
  bot: BattleParticipant,
  target: BattleParticipant,
  meshBundle: TankMeshBundle,
  effects: EffectsManager,
  ballistics: BallisticsSystem,
  isSPG: boolean
) {
  const gun =
    bot.tankDef.guns.find((g) => g.id === bot.tankDef.installedGunId) || bot.tankDef.guns[0];

  bot.reloadProgress = 0;
  meshBundle.mantletGroup.rotation.x = bot.gunElevation;
  meshBundle.rootGroup.updateMatrixWorld(true);

  meshBundle.muzzlePoint.getWorldPosition(_muzzlePos);

  if (isSPG) {
    // High-arc parabolic trajectory along elevated barrel
    meshBundle.mantletGroup.getWorldPosition(_localAim);
    _fireDir.subVectors(_muzzlePos, _localAim).normalize();
  } else {
    _targetCenter.set(target.x, target.y + 1.2, target.z);
    _fireDir.subVectors(_targetCenter, _muzzlePos).normalize();
  }

  const gunSpread = bot.modules.gun !== 'intact' ? 0.085 : isSPG ? 0.048 : 0.036;
  _fireDir.x += (Math.random() - 0.5) * gunSpread;
  _fireDir.y += (Math.random() - 0.5) * (gunSpread * 0.75);
  _fireDir.z += (Math.random() - 0.5) * gunSpread;
  _fireDir.normalize();

  const shellVelocity = isSPG ? 118 : 205;
  const shellType = isSPG ? 'HE' : 'AP';
  const proj: Projectile = {
    id: `bot_proj_${Date.now()}_${Math.random()}`,
    shooterId: bot.id,
    shooterTeam: bot.team,
    shellType,
    startX: _muzzlePos.x,
    startY: _muzzlePos.y,
    startZ: _muzzlePos.z,
    x: _muzzlePos.x,
    y: _muzzlePos.y,
    z: _muzzlePos.z,
    vx: _fireDir.x * shellVelocity,
    vy: _fireDir.y * shellVelocity,
    vz: _fireDir.z * shellVelocity,
    penetration: isSPG ? gun.penetrationAP * 0.45 : gun.penetrationAP,
    damage: isSPG ? gun.damageHE : gun.damageAP,
    alive: true,
    trail: [],
  };

  ballistics.spawnProjectile(proj);
  effects.spawn3DBurst(_muzzlePos.x, _muzzlePos.y, _muzzlePos.z, 'muzzle', isSPG ? 12 : 7);

  meshBundle.recoilOffset = 0.4;
  bot.pitchVel -= isSPG ? 0.28 : 0.16;
}
