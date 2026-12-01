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

function wrapAngle(a: number): number {
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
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

  return terrain.hasLineOfSight(
    bot.x,
    bot.y + 1.85,
    bot.z,
    target.x,
    target.y + 1.35,
    target.z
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
  physicsCallbacks: PhysicsCallbacks,
  greenCaptureProgress: number = 0,
  redCaptureProgress: number = 0
) {
  const greenTactical = terrain.getTacticalPoints('green');
  const redTactical = terrain.getTacticalPoints('red');

  let aliveGreen = 0;
  let aliveRed = 0;
  for (const p of participants) {
    if (!p.isAlive) continue;
    if (p.team === 'green') aliveGreen++;
    else aliveRed++;
  }

  for (let idx = 0; idx < participants.length; idx++) {
    const bot = participants[idx];
    if (bot.isPlayer || !bot.isAlive) continue;

    const meshBundle = tankMeshes.get(bot.id);
    if (!meshBundle) continue;

    const botDef = bot.tankDef;
    const gun = botDef.guns.find((g) => g.id === botDef.installedGunId) || botDef.guns[0];
    const isSPG = bot.aiRole === 'spg' || botDef.tankClass === 'spg';
    const isCasemate = isSPG || botDef.tankClass === 'destroyer';

    // Reload tick (affected by Ammo Rack & Loader)
    let reloadDur = gun.reloadTime;
    if (bot.modules.ammoRack === 'damaged') reloadDur *= 1.65;
    if (bot.crew.loader === 'injured') reloadDur *= 1.4;
    if (bot.reloadProgress < 1.0) {
      bot.reloadProgress = Math.min(1.0, bot.reloadProgress + dt / reloadDur);
    }

    if (bot.aiActionTimer !== undefined) {
      bot.aiActionTimer = Math.max(0, bot.aiActionTimer - dt);
    } else {
      bot.aiActionTimer = 0;
    }

    const tactical = bot.team === 'green' ? greenTactical : redTactical;
    const homeBase = bot.team === 'green' ? mapData.greenBase : mapData.redBase;
    const enemyBase = bot.team === 'green' ? mapData.redBase : mapData.greenBase;
    const homeCapProgress = bot.team === 'green' ? redCaptureProgress : greenCaptureProgress;
    const aliveEnemies = bot.team === 'green' ? aliveRed : aliveGreen;
    const lane = bot.aiLane || 'center';

    // Select spotted target prioritizing clear LOS (or highest opportunity for SPG)
    let bestTarget: BattleParticipant | null = null;
    let bestTargetClear = false;
    let bestScore = Infinity;
    let minTargetDist = Infinity;

    for (const candidate of participants) {
      if (!candidate.isAlive || candidate.team === bot.team) continue;
      if (!candidate.isSpotted) continue;

      const dist = Math.hypot(candidate.x - bot.x, candidate.z - bot.z);
      if (isSPG) {
        if (dist > 780 || dist < 45) continue;
        const speedPenalty = Math.abs(candidate.speed) * 14;
        const score = dist * 0.35 + speedPenalty + candidate.currentHP * 0.08;
        if (score < bestScore) {
          bestScore = score;
          minTargetDist = dist;
          bestTarget = candidate;
          bestTargetClear = true;
        }
      } else {
        const clear = hasClearShot(bot, candidate, terrain);
        const hpRatio = candidate.currentHP / Math.max(1, candidate.maxHP);
        const score = (clear ? dist : dist + 195) + hpRatio * 45;
        if (score < bestScore) {
          bestScore = score;
          minTargetDist = dist;
          bestTarget = candidate;
          bestTargetClear = clear;
        }
      }
    }

    bot.aiTargetId = bestTarget ? bestTarget.id : null;
    const hpRatio = bot.currentHP / Math.max(1, bot.maxHP);
    if (hpRatio < 0.28 && !isSPG) {
      bot.aiRetreating = true;
    } else if (hpRatio > 0.5) {
      bot.aiRetreating = false;
    }

    const botSeed = bot.id.charCodeAt(bot.id.length - 1) + idx * 7;
    const findSpot = (list: Array<{ x: number; z: number; lane: string }>) =>
      list.find((s) => s.lane === lane) || list[botSeed % list.length];

    // Deterministic capture point inside enemy base circle so bots spread and stay in cap
    const capAngle = (botSeed * 2.39996) % (Math.PI * 2);
    const capRad = 8 + (botSeed % 3) * 9;
    const enemyCapX = enemyBase.x + Math.cos(capAngle) * capRad;
    const enemyCapZ = enemyBase.z + Math.sin(capAngle) * capRad;

    const distToHome = Math.hypot(bot.x - homeBase.x, bot.z - homeBase.z);
    const distToEnemyBase = Math.hypot(bot.x - enemyBase.x, bot.z - enemyBase.z);

    let targetNavX = enemyCapX;
    let targetNavZ = enemyCapZ;
    let holdPosition = false;
    let angleHullForArmor = false;
    let reversePeekThrottle = 0;

    // 1. PRIORITY BASE DEFENSE: rush back to reset enemy capture if our base is contested
    const mustDefendHomeBase =
      !isSPG &&
      homeCapProgress > 12 &&
      (distToHome < 540 || bot.aiRole === 'scout' || bot.aiRole === 'flanker');

    if (mustDefendHomeBase) {
      const capperNearHome =
        bestTarget && Math.hypot(bestTarget.x - homeBase.x, bestTarget.z - homeBase.z) <= homeBase.radius + 35;
      if (capperNearHome && bestTarget && bestTargetClear && minTargetDist < 220) {
        holdPosition = true;
        targetNavX = bestTarget.x;
        targetNavZ = bestTarget.z;
      } else {
        targetNavX = homeBase.x + Math.cos(capAngle) * 14;
        targetNavZ = homeBase.z + Math.sin(capAngle) * 14;
      }
    } else if (distToEnemyBase <= enemyBase.radius * 0.78 && !isSPG) {
      // 2. INSIDE ENEMY BASE CIRCLE: stay inside circle to complete 100% capture!
      if (bestTarget && bestTargetClear && minTargetDist < 180) {
        holdPosition = true;
        angleHullForArmor = bot.aiRole === 'brawler';
        targetNavX = bestTarget.x;
        targetNavZ = bestTarget.z;
      } else {
        holdPosition = true;
        targetNavX = enemyBase.x;
        targetNavZ = enemyBase.z;
      }
    } else if (isSPG) {
      const nest = findSpot(tactical.artyNests);
      const distToNest = Math.hypot(nest.x - bot.x, nest.z - bot.z);
      if (bestTarget && minTargetDist < 130) {
        // Flanker got close to SPG — relocate away toward base corner
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = bot.x + Math.sin(awayAngle) * 110;
        targetNavZ = bot.z + Math.cos(awayAngle) * 110;
      } else if (distToNest > 14) {
        targetNavX = nest.x;
        targetNavZ = nest.z;
      } else {
        holdPosition = true;
        targetNavX = bestTarget ? bestTarget.x : enemyBase.x;
        targetNavZ = bestTarget ? bestTarget.z : enemyBase.z;
      }
    } else if (bot.aiRole === 'sniper') {
      const bushSpot = findSpot(tactical.sniperSpots);
      const distToBush = Math.hypot(bushSpot.x - bot.x, bushSpot.z - bot.z);

      if (aliveEnemies <= 5 && (!bestTarget || !bestTargetClear)) {
        // Late-game cleanup: push enemy base to secure victory
        targetNavX = enemyCapX;
        targetNavZ = enemyCapZ;
      } else if (bestTarget && minTargetDist < 95) {
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = bot.x + Math.sin(awayAngle) * 85;
        targetNavZ = bot.z + Math.cos(awayAngle) * 85;
      } else if (bestTarget && bestTargetClear) {
        holdPosition = true;
        targetNavX = bestTarget.x;
        targetNavZ = bestTarget.z;
      } else if (distToBush > 12) {
        targetNavX = bushSpot.x;
        targetNavZ = bushSpot.z;
      } else {
        holdPosition = true;
        targetNavX = enemyBase.x;
        targetNavZ = enemyBase.z;
      }
    } else if (bot.aiRole === 'scout') {
      // Stable waypoint patrol loop (zero spinning/orbiting!)
      const route = [...tactical.scoutSpots, { x: enemyCapX, z: enemyCapZ, lane: 'cap' }];
      const wpIdx = (bot.aiWaypointIndex ?? (botSeed % tactical.scoutSpots.length)) % route.length;
      const wp = route[wpIdx];

      if (bot.aiRetreating) {
        targetNavX = homeBase.x;
        targetNavZ = homeBase.z;
      } else if (aliveEnemies <= 7 && (!bestTarget || minTargetDist > 190)) {
        targetNavX = enemyCapX;
        targetNavZ = enemyCapZ;
      } else if (bestTarget && minTargetDist < 75) {
        // Too close to enemy gun — disengage toward next patrol anchor away from enemy
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = bot.x + Math.sin(awayAngle) * 95;
        targetNavZ = bot.z + Math.cos(awayAngle) * 95;
      } else {
        if (Math.hypot(wp.x - bot.x, wp.z - bot.z) < 26) {
          bot.aiWaypointIndex = (wpIdx + 1) % route.length;
        }
        const nextWp = route[(bot.aiWaypointIndex ?? wpIdx) % route.length];
        targetNavX = nextWp.x;
        targetNavZ = nextWp.z;
      }
    } else {
      // Brawler (Heavy) & Flanker (Medium)
      const laneSpot = findSpot(tactical.brawlSpots);
      const distToSpot = Math.hypot(laneSpot.x - bot.x, laneSpot.z - bot.z);

      if (bot.aiRetreating && bestTarget && minTargetDist < 140) {
        const awayAngle = Math.atan2(bot.x - bestTarget.x, bot.z - bestTarget.z);
        targetNavX = homeBase.x * 0.4 + (bot.x + Math.sin(awayAngle) * 80) * 0.6;
        targetNavZ = homeBase.z * 0.4 + (bot.z + Math.cos(awayAngle) * 80) * 0.6;
        angleHullForArmor = true;
      } else if (bestTarget && bestTargetClear) {
        if (bot.aiRole === 'brawler') {
          if (minTargetDist < 82) {
            // Angle hull armor ~32 deg ("танкувати ромбом"); straight reverse when reloading close
            angleHullForArmor = true;
            if (bot.reloadProgress < 0.62 && minTargetDist < 55) {
              reversePeekThrottle = -0.42;
            } else if (minTargetDist > 48) {
              reversePeekThrottle = 0.35;
            } else {
              holdPosition = true;
            }
            targetNavX = bestTarget.x;
            targetNavZ = bestTarget.z;
          } else {
            targetNavX = bestTarget.x * 0.68 + enemyCapX * 0.32;
            targetNavZ = bestTarget.z * 0.68 + enemyCapZ * 0.32;
          }
        } else {
          // Medium flanker: pick a fixed world flank anchor refreshed every 4s (never spins in circles!)
          const anchorReached =
            bot.aiAnchorX !== undefined &&
            bot.aiAnchorZ !== undefined &&
            Math.hypot(bot.aiAnchorX - bot.x, bot.aiAnchorZ - bot.z) < 16;

          if (bot.aiAnchorX === undefined || bot.aiAnchorZ === undefined || bot.aiActionTimer <= 0 || anchorReached) {
            const flankDir = botSeed % 2 === 0 ? 1 : -1;
            const approachAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + flankDir * 0.55;
            const stepDist = minTargetDist < 50 ? 55 : Math.min(75, minTargetDist * 0.6);
            bot.aiAnchorX = THREE.MathUtils.clamp(bot.x + Math.sin(approachAngle) * stepDist, -445, 445);
            bot.aiAnchorZ = THREE.MathUtils.clamp(bot.z + Math.cos(approachAngle) * stepDist, -445, 445);
            bot.aiActionTimer = 3.8;
          }

          if (minTargetDist < 42) {
            holdPosition = true;
            targetNavX = bestTarget.x;
            targetNavZ = bestTarget.z;
          } else {
            targetNavX = bot.aiAnchorX;
            targetNavZ = bot.aiAnchorZ;
          }
        }
      } else if (bestTarget && !bestTargetClear && minTargetDist < 220) {
        // Move steadily toward lane cover or target's flank to gain LOS
        targetNavX = distToSpot > 50 && distToHome < 320 ? laneSpot.x : bestTarget.x;
        targetNavZ = distToSpot > 50 && distToHome < 320 ? laneSpot.z : bestTarget.z;
      } else {
        // Advance through tactical lane spot toward enemy base capture zone
        if (distToSpot > 28 && distToHome < 260) {
          targetNavX = laneSpot.x;
          targetNavZ = laneSpot.z;
        } else {
          targetNavX = enemyCapX;
          targetNavZ = enemyCapZ;
        }
      }
    }

    // Clamp target within playable arena
    targetNavX = THREE.MathUtils.clamp(targetNavX, -455, 455);
    targetNavZ = THREE.MathUtils.clamp(targetNavZ, -455, 455);

    // Friendly Anti-Clumping Separation Force (keeps allied bots spread apart)
    let sepX = 0;
    let sepZ = 0;
    if (!holdPosition && reversePeekThrottle === 0) {
      for (const ally of participants) {
        if (ally === bot || !ally.isAlive || ally.team !== bot.team) continue;
        const dx = bot.x - ally.x;
        const dz = bot.z - ally.z;
        const d = Math.hypot(dx, dz);
        if (d > 0.01 && d < 15.5) {
          const push = ((15.5 - d) / 15.5) * 28;
          sepX += (dx / d) * push;
          sepZ += (dz / d) * push;
        }
      }
    }

    const navDirX = targetNavX - bot.x + sepX;
    const navDirZ = targetNavZ - bot.z + sepZ;

    // Desired hull orientation
    let desiredAngle = Math.atan2(navDirX, navDirZ);
    if (angleHullForArmor && bestTarget) {
      const diamondSign = botSeed % 2 === 0 ? 1 : -1;
      desiredAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z) + diamondSign * 0.54;
    }

    // Casemates (TD / SPG) MUST turn hull toward bestTarget when target is outside horizontal gun arc!
    let casemateNeedsHullTurn = false;
    if (isCasemate && bestTarget && (isSPG || bestTargetClear)) {
      const targetWorldAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z);
      const rel = Math.abs(wrapAngle(targetWorldAngle - bot.rotationY));
      if (rel > (isSPG ? 0.44 : 0.24)) {
        casemateNeedsHullTurn = true;
        desiredAngle = targetWorldAngle;
      }
    }

    const angleDiff = wrapAngle(desiredAngle - bot.rotationY);

    let steerInput = THREE.MathUtils.clamp(angleDiff * 2.0, -1, 1);
    // Pivot in place when sharp turn > 80 deg so bots don't carve big circles!
    let throttleInput =
      Math.abs(angleDiff) > 1.4 ? 0.05 : Math.abs(angleDiff) < 0.72 ? 0.94 : 0.38;

    if (holdPosition) {
      throttleInput = 0;
      if (casemateNeedsHullTurn) {
        steerInput = Math.abs(angleDiff) > 0.14 ? THREE.MathUtils.clamp(angleDiff * 2.2, -1, 1) : 0;
      } else if (angleHullForArmor && bestTarget) {
        steerInput = Math.abs(angleDiff) > 0.24 ? THREE.MathUtils.clamp(angleDiff * 1.6, -1, 1) : 0;
      } else {
        steerInput = 0;
      }
    } else if (reversePeekThrottle !== 0) {
      throttleInput = reversePeekThrottle;
      // Zero steer when reversing straight back so tankPhysics reverse-steer inversion won't spin bot!
      steerInput = reversePeekThrottle < 0 ? 0 : Math.abs(angleDiff) > 0.2 ? steerInput : 0;
    } else {
      // 3-Feeler Obstacle Avoidance (houses, hangars, bunkers, rocks)
      const botRadius = botDef.hullWidth * 0.64;
      const aheadDist = 11.0;
      const probeAheadX = bot.x + Math.sin(bot.rotationY) * aheadDist;
      const probeAheadZ = bot.z + Math.cos(bot.rotationY) * aheadDist;

      if (checkObstaclePointCollision(probeAheadX, probeAheadZ, botRadius, terrain)) {
        const leftAngle = bot.rotationY + 0.78;
        const rightAngle = bot.rotationY - 0.78;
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
          throttleInput = 0.52;
        } else if (!rightBlocked && leftBlocked) {
          steerInput = -1;
          throttleInput = 0.52;
        } else if (!leftBlocked && !rightBlocked) {
          steerInput = angleDiff >= 0 ? 1 : -1;
          throttleInput = 0.45;
        } else {
          // Both front feelers blocked: back straight clear cleanly (no reverse-steering donut!)
          steerInput = 0;
          throttleInput = -0.5;
        }
      }
    }

    stepTankDrivePhysics(bot, throttleInput, steerInput, false, terrain, physicsCallbacks, dt);

    // Turret traverse & slope-compensated gun elevation (plus indirect-fire ballistics for SPG)
    if (bestTarget) {
      const targetWorldAngle = Math.atan2(bestTarget.x - bot.x, bestTarget.z - bot.z);
      const rawRelAngle = wrapAngle(targetWorldAngle - bot.rotationY);
      let targetTurretAngle = rawRelAngle;

      if (botDef.tankClass === 'destroyer') {
        targetTurretAngle = THREE.MathUtils.clamp(rawRelAngle, -0.32, 0.32);
      } else if (isSPG) {
        targetTurretAngle = THREE.MathUtils.clamp(rawRelAngle, -0.55, 0.55);
      }

      const installedTurret =
        botDef.turrets.find((t) => t.id === botDef.installedTurretId) || botDef.turrets[0];
      const turretMult = bot.modules.turretRing === 'damaged' ? 0.45 : 1.0;
      const turretTurnSpeed =
        THREE.MathUtils.degToRad(installedTurret.traverseSpeed || 32) * turretMult * dt;
      const clampedDiff = wrapAngle(targetTurretAngle - bot.turretRotationY);
      if (Math.abs(clampedDiff) > 0.005) {
        bot.turretRotationY = wrapAngle(
          bot.turretRotationY +
            Math.sign(clampedDiff) * Math.min(Math.abs(clampedDiff), turretTurnSpeed)
        );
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

      const g = 9.81 * 1.45;
      let desiredRotX: number;
      if (isSPG) {
        const v = 118;
        const v2 = v * v;
        const disc = v2 * v2 - g * (g * horizDist * horizDist + 2 * dy * v2);
        if (disc >= 0) {
          desiredRotX = -Math.atan((v2 - Math.sqrt(disc)) / (g * horizDist));
        } else {
          desiredRotX = -THREE.MathUtils.degToRad(45);
        }
      } else {
        const v = 205;
        const tFlight = horizDist / v;
        const dropComp = 0.5 * g * tFlight * tFlight;
        desiredRotX = -Math.atan2(dy + dropComp, horizDist);
      }

      const minRotX = -THREE.MathUtils.degToRad(botDef.gunElevationDeg || 22);
      const maxRotX = THREE.MathUtils.degToRad(botDef.gunDepressionDeg || 8);
      const clampedRotX = THREE.MathUtils.clamp(desiredRotX, minRotX, maxRotX);
      bot.gunElevation = THREE.MathUtils.damp(bot.gunElevation, clampedRotX, 12, dt);

      // CRITICAL FIX: Compare actual turretRotationY against UNCLAMPED rawRelAngle AND gunElevation against clampedRotX!
      // Bots NEVER shoot unless turret & gun physically point at the enemy!
      const rawYawErr = wrapAngle(rawRelAngle - bot.turretRotationY);
      const yawAligned = Math.abs(rawYawErr) < (isSPG ? 0.085 : 0.075);
      const ubnOk = Math.abs(desiredRotX - clampedRotX) < 0.055;
      const pitchAligned = Math.abs(bot.gunElevation - clampedRotX) < 0.055;

      const canShoot = isSPG
        ? yawAligned && ubnOk && pitchAligned && minTargetDist > 55 && minTargetDist < 780
        : yawAligned &&
          ubnOk &&
          pitchAligned &&
          minTargetDist < (bot.aiRole === 'sniper' ? 385 : 320) &&
          bestTargetClear;

      if (bot.reloadProgress >= 1.0 && canShoot) {
        fireBotGun(bot, meshBundle, effects, ballistics, isSPG);
      }
    }
  }
}

function fireBotGun(
  bot: BattleParticipant,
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
  meshBundle.mantletGroup.getWorldPosition(_localAim);

  // ALWAYS fire strictly along actual 3D barrel vector — never warp shot sideways!
  _fireDir.subVectors(_muzzlePos, _localAim).normalize();

  const gunSpread = bot.modules.gun !== 'intact' ? 0.08 : isSPG ? 0.044 : 0.032;
  _fireDir.x += (Math.random() - 0.5) * gunSpread;
  _fireDir.y += (Math.random() - 0.5) * (gunSpread * 0.7);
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
