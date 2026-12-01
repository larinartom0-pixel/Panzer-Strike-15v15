/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import { BattleParticipant } from '../types.ts';
import { BattleTerrain } from './terrain.ts';
import { soundEngine } from './audio.ts';

export interface PhysicsCallbacks {
  onBurst: (
    x: number,
    y: number,
    z: number,
    kind: 'muzzle' | 'penetration' | 'ricochet' | 'explosion' | 'dust',
    count: number
  ) => void;
  onHitEffect: (
    x: number,
    y: number,
    z: number,
    type: 'penetration' | 'ricochet' | 'explosion' | 'track_break',
    color: string,
    damageNumber?: number,
    text?: string
  ) => void;
  onRibbon: (
    type: 'ram' | 'kill' | 'crit',
    title: string,
    value?: number
  ) => void;
}

/**
 * Steps tank drivetrain, differential track speeds, lateral grip, slope gravity,
 * and obstacle collisions (rocks, OBB ruins, and knockable trees).
 */
export function stepTankDrivePhysics(
  tank: BattleParticipant,
  forwardInput: number,
  turnInput: number,
  handbrake: boolean,
  terrain: BattleTerrain,
  callbacks: PhysicsCallbacks,
  dt: number
) {
  const tankDef = tank.tankDef;
  const engine =
    tankDef.engines.find((e) => e.id === tankDef.installedEngineId) || tankDef.engines[0];
  const suspension =
    tankDef.suspensions.find((s) => s.id === tankDef.installedSuspensionId) ||
    tankDef.suspensions[0];

  const isWheeled = tankDef.tankClass === 'wheeled';
  // Wheeled vehicles can still roll at 58% speed when wheels are damaged (unlike tracked tanks that immobilize)
  const canMove = (!tank.tracksDamaged || isWheeled) && !tank.isFlipped;
  const wheelDamageMult = isWheeled && tank.tracksDamaged ? 0.58 : 1.0;

  // Module & Crew modifiers
  const engineMult =
    tank.modules.engine === 'destroyed' ? 0.28 : tank.modules.engine === 'damaged' ? 0.62 : 1.0;
  const driverMult = tank.crew.driver === 'injured' ? 0.72 : 1.0;
  const turboBonus = tankDef.equippedGear.includes('turbo') ? 5 : 0;

  // Real km/h -> world units/s scale
  const worldScale = 0.34;
  const maxSpeedForward =
    (engine.topSpeed + turboBonus) * worldScale * engineMult * driverMult * wheelDamageMult;
  const maxSpeedReverse =
    engine.reverseSpeed * worldScale * engineMult * driverMult * wheelDamageMult;

  const hpPerTon = (engine.horsepower * engineMult) / Math.max(10, tankDef.weightTons);
  const baseAccel =
    Math.max(3.6, hpPerTon * 0.62) * driverMult * suspension.passability * wheelDamageMult;

  // Basis vectors of tank hull (+Z forward, +X left)
  const fwdX = Math.sin(tank.rotationY);
  const fwdZ = Math.cos(tank.rotationY);
  const leftX = Math.cos(tank.rotationY);
  const leftZ = -Math.sin(tank.rotationY);

  let fwdVel = tank.vx * fwdX + tank.vz * fwdZ;
  let latVel = tank.vx * leftX + tank.vz * leftZ;

  // Reverse steering: when moving backward, A/D swings rear naturally like WoT
  const effectiveTurnInput =
    fwdVel < -0.45 && forwardInput < -0.1 ? -turnInput : turnInput;

  const halfTrackGauge = tankDef.hullWidth * 0.52;

  if (!tank.isAirborne) {
    // Slope gravity along longitudinal axis (negative pitch = nose up)
    const slopeForce = 20.0 * Math.sin(tank.pitch);
    fwdVel += slopeForce * dt;

    if (canMove && !handbrake && Math.abs(forwardInput) > 0.05) {
      if (forwardInput > 0) {
        const speedRatio = Math.max(0, fwdVel / maxSpeedForward);
        const torque = baseAccel * Math.max(0.2, 1.18 - speedRatio * 0.85);
        fwdVel = Math.min(maxSpeedForward, fwdVel + torque * forwardInput * dt);
      } else {
        if (fwdVel > 0.45) {
          fwdVel = Math.max(0, fwdVel - baseAccel * 2.4 * dt);
        } else {
          const revRatio = Math.max(0, -fwdVel / maxSpeedReverse);
          const revTorque = baseAccel * 0.88 * Math.max(0.22, 1.1 - revRatio * 0.85);
          fwdVel = Math.max(-maxSpeedReverse, fwdVel + revTorque * forwardInput * dt);
        }
      }
    } else {
      const drag = handbrake ? 15.0 : 3.4 / suspension.passability;
      if (Math.abs(fwdVel) <= drag * dt) {
        fwdVel = 0;
      } else {
        fwdVel -= Math.sign(fwdVel) * drag * dt;
      }
    }

    // Track/tire lateral grip (high grip prevents sideways ice-skating, handbrake induces drift)
    const grip = handbrake ? 3.4 : (isWheeled ? 12.5 : 10.5) * suspension.passability;
    latVel *= Math.exp(-grip * dt);

    // Rotational inertia (wheeled cars pivot smoother when rolling vs neutral-steering tracked tanks)
    const wheeledSpeedFactor = isWheeled
      ? Math.min(1.0, 0.42 + Math.abs(fwdVel) * 0.12)
      : 1.0;
    const maxTurnRate =
      THREE.MathUtils.degToRad(suspension.traverseSpeed) *
      0.95 *
      driverMult *
      wheeledSpeedFactor *
      (handbrake ? 1.25 : 1.0);
    const targetTurnSpeed = canMove ? effectiveTurnInput * maxTurnRate : 0;
    tank.currentTurnSpeed = THREE.MathUtils.damp(tank.currentTurnSpeed, targetTurnSpeed, 8.5, dt);
    tank.rotationY += tank.currentTurnSpeed * dt;

    if (canMove) {
      tank.leftTrackSpeed = fwdVel - tank.currentTurnSpeed * halfTrackGauge;
      tank.rightTrackSpeed = fwdVel + tank.currentTurnSpeed * halfTrackGauge;
    } else {
      tank.leftTrackSpeed = 0;
      tank.rightTrackSpeed = 0;
    }

    // Correct outward centrifugal body roll: turning left (+turn) leans weight toward right (-X) -> +roll!
    const centrifugalRoll = tank.currentTurnSpeed * fwdVel * 0.015;
    tank.rollVel += centrifugalRoll * dt * 8.0;

    // Reconstruct world velocity
    tank.vx = fwdX * fwdVel + leftX * latVel;
    tank.vz = fwdZ * fwdVel + leftZ * latVel;
    tank.speed = fwdVel;
  } else {
    tank.rotationY += tank.currentTurnSpeed * 0.3 * dt;
    tank.leftTrackSpeed = fwdVel;
    tank.rightTrackSpeed = fwdVel;
    tank.speed = fwdVel;
  }

  // Accumulate real track travel distance for spinning roadwheels & scrolling track treads
  tank.leftTrackDist += tank.leftTrackSpeed * dt;
  tank.rightTrackDist += tank.rightTrackSpeed * dt;

  // Emit subtle track dust when moving briskly on ground
  if (!tank.isAirborne && Math.abs(fwdVel) > 3.5 && Math.random() < dt * 6) {
    const dustX = tank.x - fwdX * (tankDef.hullLength * 0.45) + (Math.random() - 0.5) * tankDef.hullWidth * 0.7;
    const dustZ = tank.z - fwdZ * (tankDef.hullLength * 0.45) + (Math.random() - 0.5) * tankDef.hullWidth * 0.7;
    callbacks.onBurst(dustX, tank.y + 0.2, dustZ, 'dust', 1);
  }

  // Integrate position within playable perimeter
  const nextX = THREE.MathUtils.clamp(tank.x + tank.vx * dt, -485, 485);
  const nextZ = THREE.MathUtils.clamp(tank.z + tank.vz * dt, -485, 485);

  const tankRadius = tankDef.hullWidth * 0.56;
  const resolved = resolveObstacleCollision(tank, nextX, nextZ, tankRadius, terrain, callbacks);
  tank.x = resolved.x;
  tank.z = resolved.z;
}

function resolveObstacleCollision(
  tank: BattleParticipant,
  nextX: number,
  nextZ: number,
  tankRadius: number,
  terrain: BattleTerrain,
  callbacks: PhysicsCallbacks
): { x: number; z: number } {
  let x = nextX;
  let z = nextZ;

  for (const obs of terrain.coverObstacles) {
    if (obs.type === 'tree') {
      if (obs.knockedDown) continue;
      const dx = x - obs.x;
      const dz = z - obs.z;
      const dist = Math.hypot(dx, dz);
      if (dist < obs.radius + tankRadius * 0.75) {
        const pushX = Math.abs(tank.vx) + Math.abs(tank.vz) > 0.2 ? tank.vx : -dx;
        const pushZ = Math.abs(tank.vx) + Math.abs(tank.vz) > 0.2 ? tank.vz : -dz;
        terrain.knockDownTree(obs, pushX, pushZ);
        tank.vx *= 0.92;
        tank.vz *= 0.92;
        callbacks.onBurst(obs.x, terrain.getHeight(obs.x, obs.z) + 0.5, obs.z, 'dust', 5);
      }
      continue;
    }

    if (obs.shape === 'box' && obs.halfW !== undefined && obs.halfD !== undefined) {
      // Exact Oriented Bounding Box (OBB) collision for bunker walls / ruins
      const rot = obs.rotationY || 0;
      const cosR = Math.cos(-rot);
      const sinR = Math.sin(-rot);
      const dx = x - obs.x;
      const dz = z - obs.z;

      const localX = dx * cosR - dz * sinR;
      const localZ = dx * sinR + dz * cosR;

      const clampedX = THREE.MathUtils.clamp(localX, -obs.halfW, obs.halfW);
      const clampedZ = THREE.MathUtils.clamp(localZ, -obs.halfD, obs.halfD);

      const diffX = localX - clampedX;
      const diffZ = localZ - clampedZ;
      const distSq = diffX * diffX + diffZ * diffZ;

      if (distSq < tankRadius * tankRadius) {
        let localNx = 0;
        let localNz = 0;
        let overlap = 0;

        if (distSq > 0.00001) {
          const dist = Math.sqrt(distSq);
          localNx = diffX / dist;
          localNz = diffZ / dist;
          overlap = tankRadius - dist;
        } else {
          // Center inside OBB: push out along nearest edge
          const penX = obs.halfW - Math.abs(localX);
          const penZ = obs.halfD - Math.abs(localZ);
          if (penX < penZ) {
            localNx = Math.sign(localX) || 1;
            overlap = penX + tankRadius;
          } else {
            localNz = Math.sign(localZ) || 1;
            overlap = penZ + tankRadius;
          }
        }

        // Transform normal back to world space
        const wCos = Math.cos(rot);
        const wSin = Math.sin(rot);
        const nx = localNx * wCos - localNz * wSin;
        const nz = localNx * wSin + localNz * wCos;

        x += nx * overlap;
        z += nz * overlap;

        const vn = tank.vx * nx + tank.vz * nz;
        if (vn < 0) {
          tank.vx -= vn * nx * 1.04;
          tank.vz -= vn * nz * 1.04;
          tank.vx *= 0.94;
          tank.vz *= 0.94;
        }
      }
      continue;
    }

    // Circle rock obstacle collision
    const dx = x - obs.x;
    const dz = z - obs.z;
    const dist = Math.hypot(dx, dz);
    const minDist = obs.radius + tankRadius;

    if (dist < minDist && dist > 0.0001) {
      const nx = dx / dist;
      const nz = dz / dist;
      x = obs.x + nx * minDist;
      z = obs.z + nz * minDist;

      const vn = tank.vx * nx + tank.vz * nz;
      if (vn < 0) {
        tank.vx -= vn * nx * 1.04;
        tank.vz -= vn * nz * 1.04;
        tank.vx *= 0.94;
        tank.vz *= 0.94;
      }
    }
  }

  return { x, z };
}

/**
 * Updates 4-corner terrain height sampling, spring-damper pitch/roll suspension,
 * airtime gravity, and realistic rollover physics.
 */
export function updateTankSuspensionAndSlope(
  tank: BattleParticipant,
  terrain: BattleTerrain,
  keys: Record<string, boolean>,
  callbacks: PhysicsCallbacks,
  dt: number
) {
  if (!tank.isAlive) return;

  const halfW = tank.tankDef.hullWidth * 0.44;
  const halfL = tank.tankDef.hullLength * 0.42;

  const cosH = Math.cos(tank.rotationY);
  const sinH = Math.sin(tank.rotationY);

  // +Z is forward, +X is left
  const flX = tank.x + sinH * halfL + cosH * halfW;
  const flZ = tank.z + cosH * halfL - sinH * halfW;
  const frX = tank.x + sinH * halfL - cosH * halfW;
  const frZ = tank.z + cosH * halfL + sinH * halfW;
  const rlX = tank.x - sinH * halfL + cosH * halfW;
  const rlZ = tank.z - cosH * halfL - sinH * halfW;
  const rrX = tank.x - sinH * halfL - cosH * halfW;
  const rrZ = tank.z - cosH * halfL + sinH * halfW;

  const hFL = terrain.getHeight(flX, flZ);
  const hFR = terrain.getHeight(frX, frZ);
  const hRL = terrain.getHeight(rlX, rlZ);
  const hRR = terrain.getHeight(rrX, rrZ);

  const avgGroundY = (hFL + hFR + hRL + hRR) * 0.25;
  const centerGroundY = terrain.getHeight(tank.x, tank.z);
  const groundY = Math.max(centerGroundY - 0.12, avgGroundY);

  // In Euler YXZ with +Z forward and +X left:
  // Nose up (front > rear) -> negative rotation.x; Left higher (left > right) -> positive rotation.z
  const terrainSlopePitch = -Math.atan2((hFL + hFR) * 0.5 - (hRL + hRR) * 0.5, halfL * 2);
  const terrainSlopeRoll = Math.atan2((hFL + hRL) * 0.5 - (hFR + hRR) * 0.5, halfW * 2);

  // Vertical gravity
  const gravityY = 22.0;
  tank.verticalVel -= gravityY * dt;
  tank.y += tank.verticalVel * dt;

  if (tank.y <= groundY) {
    if (tank.isAirborne && tank.verticalVel < -4.5) {
      tank.pitchVel += Math.abs(tank.verticalVel) * 0.065;
      callbacks.onBurst(tank.x, groundY + 0.15, tank.z, 'dust', 8);
    }
    tank.y = groundY;
    tank.verticalVel = 0;
    tank.isAirborne = false;
  } else if (tank.y - groundY > 0.35) {
    tank.isAirborne = true;
  }

  // Flipped recovery state
  if (tank.isFlipped) {
    tank.flipTimer += dt;
    tank.vx *= Math.exp(-3.2 * dt);
    tank.vz *= Math.exp(-3.2 * dt);
    tank.speed = 0;
    tank.leftTrackSpeed = 0;
    tank.rightTrackSpeed = 0;
    // Keep rolled tank hull resting on ground rather than sinking underground
    tank.y = Math.max(tank.y, groundY + 0.55);

    if (tank.flipTimer > 5.5 || (tank.isPlayer && keys['KeyR'])) {
      tank.isFlipped = false;
      tank.flipTimer = 0;
      tank.y = groundY + 0.15;
      tank.roll = terrainSlopeRoll;
      tank.rollVel = 0;
      tank.pitch = terrainSlopePitch;
      tank.pitchVel = 0;
    }
    return;
  }

  if (!tank.isAirborne) {
    const springStiffness = 36.0;
    const springDamping = 8.5;

    const pitchTorque =
      (terrainSlopePitch - tank.pitch) * springStiffness - tank.pitchVel * springDamping;
    const rollTorque =
      (terrainSlopeRoll - tank.roll) * springStiffness - tank.rollVel * springDamping;

    tank.pitchVel += pitchTorque * dt;
    tank.rollVel += rollTorque * dt;
    tank.pitch += tank.pitchVel * dt;
    tank.roll += tank.rollVel * dt;

    // Realistic tipping threshold (~56 deg lateral roll, slightly more forgiving for agile wheeled cars)
    const flipLimit = tank.tankDef.tankClass === 'wheeled' ? 1.12 : 0.98;
    if (
      Math.abs(tank.roll) > flipLimit ||
      (Math.abs(terrainSlopeRoll) > 0.88 && Math.abs(tank.speed) > 4.2)
    ) {
      tank.isFlipped = true;
      tank.flipTimer = 0;
      tank.roll = Math.sign(tank.roll || terrainSlopeRoll) * (Math.PI * 0.68);
      soundEngine.playTrackBreak();
      callbacks.onHitEffect(
        tank.x,
        tank.y + 1,
        tank.z,
        'track_break',
        '#f59e0b',
        undefined,
        'ТАНК ПЕРЕВЕРНУВСЯ!'
      );
    }
  } else {
    tank.pitchVel += 0.3 * dt;
    tank.pitch = THREE.MathUtils.clamp(tank.pitch + tank.pitchVel * dt, -0.68, 0.68);
    tank.roll += tank.rollVel * dt;
  }
}

/**
 * Resolves tank-to-tank solid collisions with 2 relaxation passes so crowded spawns
 * or multi-tank pileups never overlap or wedge inside each other.
 */
export function updateTankCollisions(
  participants: BattleParticipant[],
  callbacks: PhysicsCallbacks
) {
  const len = participants.length;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 0; i < len; i++) {
      const a = participants[i];
      if (!a.isAlive) continue;

      for (let j = i + 1; j < len; j++) {
        const b = participants[j];
        if (!b.isAlive) continue;

        const dx = b.x - a.x;
        const dz = b.z - a.z;
        const dist = Math.hypot(dx, dz);
        const radiusA = (a.tankDef.hullWidth + a.tankDef.hullLength) * 0.27;
        const radiusB = (b.tankDef.hullWidth + b.tankDef.hullLength) * 0.27;
        const minSpacing = radiusA + radiusB;

        if (dist < minSpacing && dist > 0.0001) {
          const overlap = minSpacing - dist;
          const nx = dx / dist;
          const nz = dz / dist;

          const massA = a.tankDef.weightTons;
          const massB = b.tankDef.weightTons;
          const totalMass = massA + massB;

          const ratioA = massB / totalMass;
          const ratioB = massA / totalMass;

          a.x = THREE.MathUtils.clamp(a.x - nx * overlap * ratioA, -485, 485);
          a.z = THREE.MathUtils.clamp(a.z - nz * overlap * ratioA, -485, 485);
          b.x = THREE.MathUtils.clamp(b.x + nx * overlap * ratioB, -485, 485);
          b.z = THREE.MathUtils.clamp(b.z + nz * overlap * ratioB, -485, 485);

          if (pass === 0) {
            const rvx = b.vx - a.vx;
            const rvz = b.vz - a.vz;
            const velAlongNormal = rvx * nx + rvz * nz;

            if (velAlongNormal < 0) {
              const restitution = 0.22;
              const impulseJ = (-(1 + restitution) * velAlongNormal) / (1 / massA + 1 / massB);

              a.vx -= (impulseJ / massA) * nx;
              a.vz -= (impulseJ / massA) * nz;
              b.vx += (impulseJ / massB) * nx;
              b.vz += (impulseJ / massB) * nz;

              const impactSpeed = Math.abs(velAlongNormal);
              if (impactSpeed > 2.2) {
                const impactMidX = (a.x + b.x) * 0.5;
                const impactMidZ = (a.z + b.z) * 0.5;
                const impactMidY = (a.y + b.y) * 0.5 + 0.9;

                const baseDamage = Math.pow(impactSpeed, 1.72) * 4.2;
                const damageToA = Math.round(baseDamage * (massB / massA));
                const damageToB = Math.round(baseDamage * (massA / massB));

                if (a.team !== b.team) {
                  a.currentHP = Math.max(0, a.currentHP - damageToA);
                  b.currentHP = Math.max(0, b.currentHP - damageToB);

                  if (a.baseCapturePoints > 0) a.baseCapturePoints = 0;
                  if (b.baseCapturePoints > 0) b.baseCapturePoints = 0;

                  soundEngine.playPenetration();
                  callbacks.onBurst(impactMidX, impactMidY, impactMidZ, 'ricochet', 10);
                  callbacks.onHitEffect(
                    impactMidX,
                    impactMidY,
                    impactMidZ,
                    'ricochet',
                    '#f59e0b',
                    Math.max(damageToA, damageToB),
                    'ТАРАН!'
                  );

                  if (a.isPlayer) {
                    callbacks.onRibbon('ram', `Таран! -${damageToB} HP`, damageToB);
                  } else if (b.isPlayer) {
                    callbacks.onRibbon('ram', `Таран! -${damageToA} HP`, damageToA);
                  }

                  if (a.currentHP <= 0 && a.isAlive) {
                    a.isAlive = false;
                    callbacks.onBurst(a.x, a.y + 1, a.z, 'explosion', 16);
                    soundEngine.playExplosion();
                    if (b.isPlayer) callbacks.onRibbon('kill', `Знищено тараном: ${a.name}`);
                  }
                  if (b.currentHP <= 0 && b.isAlive) {
                    b.isAlive = false;
                    callbacks.onBurst(b.x, b.y + 1, b.z, 'explosion', 16);
                    soundEngine.playExplosion();
                    if (a.isPlayer) callbacks.onRibbon('kill', `Знищено тараном: ${b.name}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}

export function checkObstaclePointCollision(
  x: number,
  z: number,
  tankRadius: number,
  terrain: BattleTerrain
): boolean {
  for (const obs of terrain.coverObstacles) {
    if (obs.type === 'tree') continue; // AI and players can drive through trees cleanly
    if (obs.shape === 'box' && obs.halfW !== undefined && obs.halfD !== undefined) {
      const rot = obs.rotationY || 0;
      const cosR = Math.cos(-rot);
      const sinR = Math.sin(-rot);
      const dx = x - obs.x;
      const dz = z - obs.z;
      const localX = dx * cosR - dz * sinR;
      const localZ = dx * sinR + dz * cosR;
      const clampedX = THREE.MathUtils.clamp(localX, -obs.halfW, obs.halfW);
      const clampedZ = THREE.MathUtils.clamp(localZ, -obs.halfD, obs.halfD);
      const diffX = localX - clampedX;
      const diffZ = localZ - clampedZ;
      if (diffX * diffX + diffZ * diffZ < tankRadius * tankRadius) return true;
    } else {
      const d = Math.hypot(x - obs.x, z - obs.z);
      if (d < obs.radius + tankRadius) return true;
    }
  }
  return false;
}
