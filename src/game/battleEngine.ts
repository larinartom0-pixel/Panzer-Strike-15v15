/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import * as THREE from 'three';
import {
  BattleParticipant,
  BattleRibbon,
  BattleSummary,
  HitEffect,
  MapData,
  Projectile,
  TankDefinition,
} from '../types.ts';
import { soundEngine } from './audio.ts';
import {
  buildTank3D,
  disposeTank3D,
  markTankDestroyedVisual,
  TankMeshBundle,
} from './proceduralModels.ts';
import { INITIAL_TANKS, BOT_NAMES } from './tanksData.ts';
import { BattleTerrain } from './terrain.ts';
import { EffectsManager } from './effectsManager.ts';
import { BallisticsSystem } from './ballistics.ts';
import {
  PhysicsCallbacks,
  stepTankDrivePhysics,
  updateTankCollisions,
  updateTankSuspensionAndSlope,
} from './tankPhysics.ts';
import { updateBotAI } from './aiController.ts';

export class BattleEngine {
  public scene: THREE.Scene;
  public camera: THREE.PerspectiveCamera;
  public renderer: THREE.WebGLRenderer;
  public terrain: BattleTerrain;
  public mapData: MapData;

  private effects: EffectsManager;
  private ballistics: BallisticsSystem;
  private physicsCallbacks: PhysicsCallbacks;

  // 15 vs 15 Participants
  public participants: BattleParticipant[] = [];
  public tankMeshes: Map<string, TankMeshBundle> = new Map();
  public player!: BattleParticipant;

  // Base Capture State
  public greenCaptureProgress: number = 0;
  public redCaptureProgress: number = 0;
  public greenCapturingCount: number = 0;
  public redCapturingCount: number = 0;

  // Battle State
  public battleTimeRemaining: number = 600; // 10 minutes
  public isBattleOver: boolean = false;
  public battleSummary: BattleSummary | null = null;
  public onBattleEndCallback?: (summary: BattleSummary) => void;

  // Camera, Spectator & Aiming
  public isSniperMode: boolean = false;
  public sniperZoomLevel: number = 1;
  public cameraDistance: number = 15;
  public cameraYaw: number = 0;
  public cameraPitch: number = 0.28;
  public spgAimX: number = 0;
  public spgAimZ: number = 0;
  private wasSpgMode: boolean = false;
  public aimTargetPoint: THREE.Vector3 = new THREE.Vector3();
  public isAimBlockedByUBN: boolean = false;
  public isGunAiming: boolean = false;
  public isOutsideGunArc: boolean = false;
  public penetrationIndicator: 'green' | 'orange' | 'red' | 'none' = 'none';
  public targetTankName: string = '';
  public currentDispersion: number = 0.35;
  public spectatingTargetId: string | null = null;
  private deathSpectateTimer: number = 0;
  private wasPlayerAlive: boolean = true;

  // Input state
  public keys: Record<string, boolean> = {};
  public mouseLookDelta: { x: number; y: number } = { x: 0, y: 0 };
  public isFiringRequested: boolean = false;
  public virtualThrottle: number = 0;
  public virtualSteer: number = 0;

  // Statistics tracked for player
  public playerShotsFired: number = 0;
  public playerShotsHit: number = 0;
  public playerPenetrations: number = 0;

  // Pre-allocated scratch helpers
  private readonly _raycaster = new THREE.Raycaster();
  private readonly _ndcCenter = new THREE.Vector2(0, 0);
  private readonly _v1 = new THREE.Vector3();
  private readonly _v2 = new THREE.Vector3();
  private readonly _v3 = new THREE.Vector3();
  private readonly _v4 = new THREE.Vector3();
  private readonly _nMat = new THREE.Matrix3();
  private lastBaseAlarmTime = 0;

  constructor(
    scene: THREE.Scene,
    camera: THREE.PerspectiveCamera,
    renderer: THREE.WebGLRenderer,
    mapData: MapData,
    playerTankDef: TankDefinition
  ) {
    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this.mapData = mapData;
    this.terrain = new BattleTerrain(mapData);
    this.effects = new EffectsManager(scene);
    this.ballistics = new BallisticsSystem(scene);

    this.physicsCallbacks = {
      onBurst: (x, y, z, kind, count) => this.effects.spawn3DBurst(x, y, z, kind, count),
      onHitEffect: (x, y, z, type, color, dmg, text) =>
        this.effects.spawnHitEffect(x, y, z, type, color, dmg, text),
      onRibbon: (type, title, value) => this.effects.addBattleRibbon(type, title, value),
    };

    this.initBattlefield(playerTankDef);
  }

  public get projectiles(): Projectile[] {
    return this.ballistics.projectiles;
  }

  public get hitEffects(): HitEffect[] {
    return this.effects.hitEffects;
  }

  public get battleRibbons(): BattleRibbon[] {
    return this.effects.battleRibbons;
  }

  public addBattleRibbon(type: BattleRibbon['type'], title: string, value?: number) {
    this.effects.addBattleRibbon(type, title, value);
  }

  public get spectatedTank(): BattleParticipant | null {
    if (this.player?.isAlive) return this.player;
    if (this.spectatingTargetId) {
      const target = this.participants.find((p) => p.id === this.spectatingTargetId);
      if (target) return target;
    }
    return this.player || null;
  }

  public cycleSpectator(dir: 1 | -1 = 1) {
    const aliveAllies = this.participants.filter((p) => p.team === 'green' && p.isAlive);
    if (aliveAllies.length === 0) {
      this.spectatingTargetId = null;
      return;
    }
    const curIdx = aliveAllies.findIndex((p) => p.id === this.spectatingTargetId);
    const nextIdx =
      curIdx === -1
        ? 0
        : (curIdx + dir + aliveAllies.length) % aliveAllies.length;
    this.spectatingTargetId = aliveAllies[nextIdx].id;
    this.deathSpectateTimer = 0;
  }

  private initBattlefield(playerTankDef: TankDefinition) {
    this.terrain.build(this.scene, this.renderer);
    this.spawnParticipants(playerTankDef);

    if (this.player) {
      this.cameraYaw = this.player.rotationY + Math.PI;
    }
  }

  private createFreshModules() {
    return {
      engine: 'intact' as const,
      ammoRack: 'intact' as const,
      fuelTank: 'intact' as const,
      gun: 'intact' as const,
      turretRing: 'intact' as const,
      optics: 'intact' as const,
      tracks: 'intact' as const,
    };
  }

  private createFreshCrew() {
    return {
      commander: 'healthy' as const,
      gunner: 'healthy' as const,
      driver: 'healthy' as const,
      loader: 'healthy' as const,
      radioOperator: 'healthy' as const,
    };
  }

  private createParticipant(
    id: string,
    name: string,
    team: 'green' | 'red',
    isPlayer: boolean,
    tankDef: TankDefinition,
    x: number,
    z: number,
    heading: number,
    aiRole?: BattleParticipant['aiRole'],
    aiLane?: BattleParticipant['aiLane']
  ): BattleParticipant {
    const installedTurret =
      tankDef.turrets.find((t) => t.id === tankDef.installedTurretId) || tankDef.turrets[0];

    return {
      id,
      name,
      team,
      isPlayer,
      tankDef,
      x,
      y: this.terrain.getHeight(x, z),
      z,
      vx: 0,
      vz: 0,
      verticalVel: 0,
      isAirborne: false,
      rotationY: heading,
      turretRotationY: 0,
      gunElevation: 0,
      speed: 0,
      currentTurnSpeed: 0,
      leftTrackSpeed: 0,
      rightTrackSpeed: 0,
      leftTrackDist: 0,
      rightTrackDist: 0,
      maxHP: installedTurret.hpBonus,
      currentHP: installedTurret.hpBonus,
      isAlive: true,
      isSpotted: team === 'green',
      spotTimer: team === 'green' ? 999999 : 0,
      reloadProgress: isPlayer ? 1.0 : 0.8 + Math.random() * 0.2,
      activeShell: tankDef.tankClass === 'spg' ? 'HE' : 'AP',
      shellsRemaining: isPlayer ? { ...tankDef.shellLoadout } : { AP: 40, APCR: 15, HE: 30 },
      tracksDamaged: false,
      tracksRepairTimer: 0,
      engineDamaged: false,
      gunDamaged: false,
      modules: this.createFreshModules(),
      crew: this.createFreshCrew(),
      isOnFire: false,
      fireTimer: 0,
      consumableCooldowns: { repairKit: 0, medKit: 0, fireExtinguisher: 0 },
      damageDealt: 0,
      kills: 0,
      spottedCount: 0,
      baseCapturePoints: 0,
      damageBlocked: 0,
      pitch: 0,
      roll: 0,
      pitchVel: 0,
      rollVel: 0,
      isFlipped: false,
      flipTimer: 0,
      aiRole,
      aiLane,
      aiActionTimer: Math.random() * 2,
    };
  }

  private roleForTankClass(tankClass: TankDefinition['tankClass']): BattleParticipant['aiRole'] {
    switch (tankClass) {
      case 'spg':
        return 'spg';
      case 'wheeled':
      case 'light':
        return 'scout';
      case 'destroyer':
        return 'sniper';
      case 'heavy':
        return 'brawler';
      default:
        return 'flanker';
    }
  }

  private spawnParticipants(playerTankDef: TankDefinition) {
    const greenBase = this.mapData.greenBase;
    const redBase = this.mapData.redBase;
    const lanes: Array<'left' | 'center' | 'right'> = ['left', 'center', 'right'];

    // Structured realistic WoT 15-vehicle team composition (Heavies, Mediums, TDs, Wheeled/Light Scouts, 2 SPGs)
    const rosterIds = [
      'is3_heavy',
      'tiger_2',
      'e75_heavy',
      'kv1_heavy',
      't34_85',
      'sherman_fury',
      't34_85',
      'su100_destroyer',
      'grille_15',
      'su100_destroyer',
      'amd_178b',
      'ebr_105',
      'amx13_75',
      'gw_panther',
      'm40_m43',
    ];
    const tankById = new Map(INITIAL_TANKS.map((t) => [t.id, t]));

    // 1. Spawn Player
    const playerX = greenBase.x + (Math.random() - 0.5) * 16;
    const playerZ = greenBase.z + (Math.random() - 0.5) * 16;
    const playerHeading = Math.atan2(redBase.x - greenBase.x, redBase.z - greenBase.z);

    this.player = this.createParticipant(
      'player_green_1',
      'Командир (Ви)',
      'green',
      true,
      playerTankDef,
      playerX,
      playerZ,
      playerHeading
    );
    this.participants.push(this.player);

    const playerMeshBundle = buildTank3D(playerTankDef, 'green', true);
    this.tankMeshes.set(this.player.id, playerMeshBundle);
    this.scene.add(playerMeshBundle.rootGroup);

    // 2. Spawn 14 Allied Green Bots (role accurately matches tankClass!)
    for (let i = 0; i < 14; i++) {
      const botDef = tankById.get(rosterIds[i % rosterIds.length]) || INITIAL_TANKS[i % INITIAL_TANKS.length];
      const offsetX = ((i % 5) - 2) * 18 + (Math.random() - 0.5) * 4;
      const offsetZ = (Math.floor(i / 5) + 1) * 18 + (Math.random() - 0.5) * 4;
      const bx = greenBase.x + offsetX;
      const bz = greenBase.z + offsetZ;
      const role = this.roleForTankClass(botDef.tankClass);
      const lane = lanes[i % 3];

      const bot = this.createParticipant(
        `bot_green_${i + 2}`,
        BOT_NAMES.green[i % BOT_NAMES.green.length],
        'green',
        false,
        botDef,
        bx,
        bz,
        playerHeading,
        role,
        lane
      );
      this.participants.push(bot);

      const meshBundle = buildTank3D(botDef, 'green', false);
      this.tankMeshes.set(bot.id, meshBundle);
      this.scene.add(meshBundle.rootGroup);
    }

    // 3. Spawn 15 Enemy Red Bots
    const redHeading = Math.atan2(greenBase.x - redBase.x, greenBase.z - redBase.z);
    for (let i = 0; i < 15; i++) {
      const botDef = tankById.get(rosterIds[i % rosterIds.length]) || INITIAL_TANKS[i % INITIAL_TANKS.length];
      const offsetX = ((i % 5) - 2) * 18 + (Math.random() - 0.5) * 4;
      const offsetZ = Math.floor(i / 5) * 18 + (Math.random() - 0.5) * 4;
      const rx = redBase.x + offsetX;
      const rz = redBase.z + offsetZ;
      const role = this.roleForTankClass(botDef.tankClass);
      const lane = lanes[i % 3];

      const bot = this.createParticipant(
        `bot_red_${i + 1}`,
        BOT_NAMES.red[i % BOT_NAMES.red.length],
        'red',
        false,
        botDef,
        rx,
        rz,
        redHeading,
        role,
        lane
      );
      this.participants.push(bot);

      const meshBundle = buildTank3D(botDef, 'red', false);
      this.tankMeshes.set(bot.id, meshBundle);
      this.scene.add(meshBundle.rootGroup);
    }
  }

  public useConsumable(type: 'repairKit' | 'medKit' | 'fireExtinguisher') {
    const p = this.player;
    if (!p || !p.isAlive) return;
    if (p.consumableCooldowns[type] > 0) return;

    if (type === 'repairKit') {
      const hasDamage =
        p.tracksDamaged ||
        p.engineDamaged ||
        p.gunDamaged ||
        Object.values(p.modules).some((m) => m !== 'intact');
      if (!hasDamage) return;

      p.tracksDamaged = false;
      p.tracksRepairTimer = 0;
      p.engineDamaged = false;
      p.gunDamaged = false;
      p.modules = this.createFreshModules();
      p.consumableCooldowns.repairKit = 45;
      soundEngine.playReloadFinish();
      this.effects.addBattleRibbon('crit', 'Ремкомплект: модулі полагоджено');
    } else if (type === 'medKit') {
      const hasInjured = Object.values(p.crew).some((c) => c === 'injured');
      if (!hasInjured) return;

      p.crew = this.createFreshCrew();
      p.consumableCooldowns.medKit = 45;
      soundEngine.playReloadFinish();
      this.effects.addBattleRibbon('crit', 'Аптечка: екіпаж вилікувано');
    } else if (type === 'fireExtinguisher') {
      if (!p.isOnFire) return;
      p.isOnFire = false;
      p.fireTimer = 0;
      p.consumableCooldowns.fireExtinguisher = 45;
      soundEngine.playReloadFinish();
      this.effects.addBattleRibbon('fire', 'Пожежу ліквідовано!');
    }
  }

  public update(dt: number) {
    if (this.isBattleOver) return;

    const clampedDt = Math.min(dt, 0.05);

    this.battleTimeRemaining -= clampedDt;
    if (this.battleTimeRemaining <= 0) {
      this.finishBattle('timeout');
      return;
    }

    // 1. Modules, Fire DoT & Consumable Cooldowns
    this.updateModulesAndFire(clampedDt);

    // 2. Player Drive Physics, Reload & Dispersion
    this.updatePlayerMovement(clampedDt);

    // 3. AI Bots Decisions & Drive Physics
    updateBotAI(
      clampedDt,
      this.participants,
      this.tankMeshes,
      this.terrain,
      this.mapData,
      this.effects,
      this.ballistics,
      this.physicsCallbacks,
      this.greenCaptureProgress,
      this.redCaptureProgress
    );

    // 4. 4-Corner Suspension, Slope Pitch/Roll & Rollover Physics
    for (const tank of this.participants) {
      updateTankSuspensionAndSlope(
        tank,
        this.terrain,
        this.keys,
        this.physicsCallbacks,
        clampedDt
      );
    }

    // 5. 2-Pass Tank-to-Tank Collisions & Ramming Physics
    updateTankCollisions(this.participants, this.physicsCallbacks);

    // 6. Sync Hull/Wheel/Track/Turret 3D Meshes before Camera & Aiming
    this.sync3DMeshes(clampedDt);

    // 7. Update Camera, Slope-Compensated Turret/Gun Aim & Armor Pen Indicator (Zero 1-frame lag!)
    this.updateCameraAndAim(clampedDt);

    // 8. Process Player Firing (uses synced barrel & aimTargetPoint from this exact frame)
    this.processPlayerFire();

    // 9. Update Ballistics, Tracers & Armor Penetration
    this.ballistics.update(
      clampedDt,
      this.participants,
      this.tankMeshes,
      this.terrain,
      this.effects,
      this.player.id,
      (pen) => {
        this.playerShotsHit++;
        if (pen) this.playerPenetrations++;
      }
    );

    // 10. Spotting System (View range + Bush concealment + Terrain LOS)
    this.updateSpotting(clampedDt);

    // 11. Base Capture
    this.updateBaseCapture(clampedDt);

    // 12. Visual Particles, Floating Hits & Animated Terrain Flags/Trees
    this.effects.update(clampedDt);
    this.terrain.update(clampedDt);

    // 13. Check Win / Loss
    this.checkBattleStatus();
  }

  private updateModulesAndFire(dt: number) {
    for (const tank of this.participants) {
      if (!tank.isAlive) {
        tank.vx = 0;
        tank.vz = 0;
        tank.speed = 0;
        tank.currentTurnSpeed = 0;
        tank.leftTrackSpeed = 0;
        tank.rightTrackSpeed = 0;
        tank.isOnFire = false;
        if (tank.isPlayer && this.wasPlayerAlive) {
          this.wasPlayerAlive = false;
          this.isSniperMode = false;
          this.sniperZoomLevel = 1;
          this.deathSpectateTimer = 1.6;
          soundEngine.updateEngineSound(0, false);
          this.effects.addBattleRibbon('crit', 'ВАШ ТАНК ЗНИЩЕНО');
        }
        continue;
      }

      if (tank.consumableCooldowns.repairKit > 0) {
        tank.consumableCooldowns.repairKit = Math.max(0, tank.consumableCooldowns.repairKit - dt);
      }
      if (tank.consumableCooldowns.medKit > 0) {
        tank.consumableCooldowns.medKit = Math.max(0, tank.consumableCooldowns.medKit - dt);
      }
      if (tank.consumableCooldowns.fireExtinguisher > 0) {
        tank.consumableCooldowns.fireExtinguisher = Math.max(
          0,
          tank.consumableCooldowns.fireExtinguisher - dt
        );
      }

      if (tank.tracksDamaged) {
        const repairRate = tank.tankDef.equippedGear.includes('repair_kit') ? 1.45 : 1.0;
        tank.tracksRepairTimer -= dt * repairRate;
        if (tank.tracksRepairTimer <= 0) {
          tank.tracksDamaged = false;
          tank.modules.tracks = 'intact';
        }
      }

      if (tank.isOnFire) {
        tank.fireTimer -= dt;
        const fireDps = tank.maxHP * 0.045;
        tank.currentHP = Math.max(0, tank.currentHP - fireDps * dt);

        if (Math.random() < dt * 12) {
          this.effects.spawn3DParticle(
            tank.x + (Math.random() - 0.5) * 1.4,
            tank.y + 1.5,
            tank.z + (Math.random() - 0.5) * 1.4,
            (Math.random() - 0.5) * 1.5,
            3.5 + Math.random() * 2.5,
            (Math.random() - 0.5) * 1.5,
            Math.random() < 0.5 ? 0xf97316 : 0x262626,
            0.55,
            0.35,
            1.1,
            -1.0
          );
        }

        if (!tank.isPlayer && tank.fireTimer < 3.5 && tank.consumableCooldowns.fireExtinguisher <= 0) {
          tank.isOnFire = false;
          tank.fireTimer = 0;
          tank.consumableCooldowns.fireExtinguisher = 45;
        }

        if (tank.fireTimer <= 0) {
          tank.isOnFire = false;
        }

        if (tank.currentHP <= 0 && tank.isAlive) {
          tank.isAlive = false;
          this.effects.spawn3DBurst(tank.x, tank.y + 1.2, tank.z, 'explosion', 18);
          soundEngine.playExplosion();
        }
      }
    }
  }

  private updatePlayerMovement(dt: number) {
    if (!this.player.isAlive) return;

    const tankDef = this.player.tankDef;
    const engine =
      tankDef.engines.find((e) => e.id === tankDef.installedEngineId) || tankDef.engines[0];

    let forwardInput = this.virtualThrottle;
    if (this.keys['KeyW'] || this.keys['ArrowUp']) forwardInput += 1;
    if (this.keys['KeyS'] || this.keys['ArrowDown']) forwardInput -= 1;
    forwardInput = THREE.MathUtils.clamp(forwardInput, -1, 1);

    let turnInput = this.virtualSteer;
    // KeyA (+1 -> +rotationY = Turn LEFT), KeyD (-1 -> -rotationY = Turn RIGHT)
    if (this.keys['KeyA'] || this.keys['ArrowLeft']) turnInput += 1;
    if (this.keys['KeyD'] || this.keys['ArrowRight']) turnInput -= 1;
    turnInput = THREE.MathUtils.clamp(turnInput, -1, 1);

    const handbrake = Boolean(this.keys['Space']);

    stepTankDrivePhysics(
      this.player,
      forwardInput,
      turnInput,
      handbrake,
      this.terrain,
      this.physicsCallbacks,
      dt
    );

    const maxSpeedForward = engine.topSpeed * 0.34;
    soundEngine.updateEngineSound(
      this.player.speed / maxSpeedForward,
      Math.abs(this.player.speed) > 0.25 || Math.abs(turnInput) > 0.05
    );

    const installedGun =
      tankDef.guns.find((g) => g.id === tankDef.installedGunId) || tankDef.guns[0];
    let reloadDuration = installedGun.reloadTime;
    if (tankDef.equippedGear.includes('rammer')) reloadDuration *= 0.9;
    if (this.player.modules.ammoRack === 'damaged') reloadDuration *= 1.65;
    if (this.player.crew.loader === 'injured') reloadDuration *= 1.4;

    if (this.player.reloadProgress < 1.0) {
      this.player.reloadProgress += dt / reloadDuration;
      if (this.player.reloadProgress >= 1.0) {
        this.player.reloadProgress = 1.0;
        soundEngine.playReloadFinish();
      }
    }

    const gunDmgMult = this.player.modules.gun !== 'intact' ? 1.85 : 1.0;
    const gunnerMult = this.player.crew.gunner === 'injured' ? 1.35 : 1.0;
    const isSPG = tankDef.tankClass === 'spg';
    const isMovingOrTurning =
      Math.abs(this.player.speed) >= 0.25 ||
      Math.abs(turnInput) >= 0.05 ||
      Math.abs(this.player.currentTurnSpeed) >= 0.06;
    const baseDisp = installedGun.dispersion * gunDmgMult * gunnerMult;
    let targetDispersion = baseDisp;
    if (isMovingOrTurning) {
      targetDispersion *= isSPG ? 3.2 : 2.2;
    } else if (this.isGunAiming || this.isOutsideGunArc) {
      targetDispersion *= isSPG ? 2.4 : 1.7;
    }

    const baseAimSpeed = isSPG ? 1.35 : 2.8;
    const aimSpeed = this.player.crew.gunner === 'injured' ? baseAimSpeed * 0.62 : baseAimSpeed;
    this.currentDispersion = THREE.MathUtils.damp(
      this.currentDispersion,
      targetDispersion,
      isMovingOrTurning ? 7.5 : aimSpeed,
      dt
    );
  }

  private processPlayerFire() {
    if (!this.isFiringRequested) return;
    this.isFiringRequested = false;

    if (!this.player.isAlive || this.player.reloadProgress < 1.0) return;

    const meshBundle = this.tankMeshes.get(this.player.id);
    if (!meshBundle) return;

    const tankDef = this.player.tankDef;
    const gun = tankDef.guns.find((g) => g.id === tankDef.installedGunId) || tankDef.guns[0];

    const currentShellType = this.player.activeShell;
    const isSPG = tankDef.tankClass === 'spg';

    // SPG cannot fire blind indirect rounds while barrel is far off-sector or still slewing wildly
    if (isSPG && (this.isOutsideGunArc || this.isGunAiming) && this.isSniperMode) {
      this.effects.addBattleRibbon(
        'crit',
        this.isOutsideGunArc
          ? 'САУ: Поверніть корпус [A/D] до цілі!'
          : 'САУ: Зачекайте наведення ствола!'
      );
      return;
    }

    if (this.player.shellsRemaining[currentShellType] <= 0) return;

    this.player.shellsRemaining[currentShellType]--;
    this.player.reloadProgress = 0;
    this.playerShotsFired++;

    meshBundle.rootGroup.updateMatrixWorld(true);
    meshBundle.muzzlePoint.getWorldPosition(this._v1);
    meshBundle.mantletGroup.getWorldPosition(this._v2);

    const barrelDir = this._v3.subVectors(this._v1, this._v2).normalize();
    const fireDir = this._v4;

    const shellVelocity = isSPG
      ? 118
      : currentShellType === 'APCR'
      ? 265
      : currentShellType === 'HE'
      ? 165
      : 210;

    // ALWAYS fire physically along the actual 3D barrel vector — never warp shot to crosshair!
    fireDir.copy(barrelDir);

    const spreadMult = this.isGunAiming || this.isOutsideGunArc ? 1.65 : 1.0;
    const spreadScale = this.currentDispersion * (isSPG ? 0.045 : 0.028) * spreadMult;
    fireDir.x += (Math.random() - 0.5) * spreadScale;
    fireDir.y += (Math.random() - 0.5) * spreadScale;
    fireDir.z += (Math.random() - 0.5) * spreadScale;
    fireDir.normalize();

    const isHeavyGun = gun.damageAP >= 300 || isSPG;

    const penetration =
      currentShellType === 'APCR'
        ? gun.penetrationAPCR
        : currentShellType === 'HE'
        ? gun.penetrationAP * 0.45
        : gun.penetrationAP;

    const damage = currentShellType === 'HE' ? gun.damageHE : gun.damageAP;

    const proj: Projectile = {
      id: `proj_${Date.now()}_${Math.random()}`,
      shooterId: this.player.id,
      shooterTeam: 'green',
      shellType: currentShellType,
      startX: this._v1.x,
      startY: this._v1.y,
      startZ: this._v1.z,
      x: this._v1.x,
      y: this._v1.y,
      z: this._v1.z,
      vx: fireDir.x * shellVelocity,
      vy: fireDir.y * shellVelocity,
      vz: fireDir.z * shellVelocity,
      penetration,
      damage,
      alive: true,
      trail: [],
    };

    this.ballistics.spawnProjectile(proj);

    soundEngine.playCannonShot(isHeavyGun);
    meshBundle.recoilOffset = 0.55;
    this.player.pitchVel -= isHeavyGun ? 0.35 : 0.18;

    this.effects.spawn3DBurst(this._v1.x, this._v1.y, this._v1.z, 'muzzle', 12);
    this.effects.spawnHitEffect(this._v1.x, this._v1.y, this._v1.z, 'explosion', '#f59e0b');
  }

  private sync3DMeshes(dt: number) {
    for (const tank of this.participants) {
      const bundle = this.tankMeshes.get(tank.id);
      if (!bundle) continue;

      bundle.rootGroup.position.set(tank.x, tank.y, tank.z);
      bundle.rootGroup.rotation.order = 'YXZ';
      bundle.rootGroup.rotation.y = tank.rotationY;
      bundle.rootGroup.rotation.x = tank.pitch;
      bundle.rootGroup.rotation.z = tank.roll;

      bundle.turretGroup.rotation.y = tank.turretRotationY;
      bundle.mantletGroup.rotation.x = tank.gunElevation;

      // Differential roadwheel spin & scrolling track belt UVs (+X rotation rolls forward toward +Z)
      const leftAngle = tank.leftTrackDist / bundle.wheelRadius;
      const rightAngle = tank.rightTrackDist / bundle.wheelRadius;
      for (const w of bundle.leftWheels) {
        w.rotation.x = leftAngle;
      }
      for (const w of bundle.rightWheels) {
        w.rotation.x = rightAngle;
      }
      if (bundle.steeringWheels.length > 0) {
        const steerAngle = THREE.MathUtils.clamp(tank.currentTurnSpeed * 0.42, -0.45, 0.45);
        for (const sw of bundle.steeringWheels) {
          sw.rotation.y = THREE.MathUtils.damp(sw.rotation.y, steerAngle, 12, dt);
        }
      }
      bundle.leftTrackTexture.offset.y = -(tank.leftTrackDist * 0.45);
      bundle.rightTrackTexture.offset.y = -(tank.rightTrackDist * 0.45);

      // Apply scorched wreck visual & persistent dark smoke on destroyed tanks
      if (!tank.isAlive) {
        markTankDestroyedVisual(bundle);
        if (!tank.ammoRackDetonated) {
          bundle.mantletGroup.rotation.x = Math.max(tank.gunElevation, 0.14);
        } else if (bundle.turretGroup.position.y < 14) {
          bundle.turretGroup.position.y += 14 * dt;
          bundle.turretGroup.rotation.x += 2.8 * dt;
          bundle.turretGroup.rotation.z += 1.6 * dt;
        }
        if (Math.random() < dt * 4.5) {
          this.effects.spawn3DParticle(
            tank.x + (Math.random() - 0.5) * 0.9,
            tank.y + 1.1,
            tank.z + (Math.random() - 0.5) * 0.9,
            (Math.random() - 0.5) * 0.8,
            2.4 + Math.random() * 1.4,
            (Math.random() - 0.5) * 0.8,
            Math.random() < 0.18 ? 0xea580c : 0x18181b,
            0.55,
            1.65,
            1.35,
            -0.6
          );
        }
      }

      if (bundle.recoilOffset > 0) {
        bundle.recoilOffset = Math.max(0, bundle.recoilOffset - 2.5 * dt);
        bundle.gunBarrelMesh.position.z = -bundle.recoilOffset;
      }

      if (!tank.isAlive) {
        bundle.rootGroup.visible = true;
      } else {
        bundle.rootGroup.visible = tank.team === 'green' || tank.isSpotted;
      }
    }
  }

  private updateCameraAndAim(dt: number) {
    if (!this.player) return;

    const isSPG = this.player.tankDef.tankClass === 'spg';
    const isSpgOverhead = isSPG && this.isSniperMode && this.player.isAlive;

    if (isSpgOverhead) {
      if (!this.wasSpgMode) {
        this.wasSpgMode = true;
        // Initialize strategic artillery aim 160m ahead of tank or near red base
        const fwdX = Math.sin(this.player.rotationY);
        const fwdZ = Math.cos(this.player.rotationY);
        this.spgAimX = THREE.MathUtils.clamp(this.player.x + fwdX * 180, -450, 450);
        this.spgAimZ = THREE.MathUtils.clamp(this.player.z + fwdZ * 180, -450, 450);
      }

      // Pan overhead artillery reticle using mouseLookDelta aligned with map direction
      const panSpeed = 0.48 / Math.max(1, this.sniperZoomLevel * 0.65);
      const viewFwdX = -Math.sin(this.cameraYaw);
      const viewFwdZ = -Math.cos(this.cameraYaw);
      const viewRightX = Math.cos(this.cameraYaw);
      const viewRightZ = -Math.sin(this.cameraYaw);

      this.spgAimX = THREE.MathUtils.clamp(
        this.spgAimX + (viewRightX * this.mouseLookDelta.x - viewFwdX * this.mouseLookDelta.y) * panSpeed,
        -475,
        475
      );
      this.spgAimZ = THREE.MathUtils.clamp(
        this.spgAimZ + (viewRightZ * this.mouseLookDelta.x - viewFwdZ * this.mouseLookDelta.y) * panSpeed,
        -475,
        475
      );
      this.mouseLookDelta.x = 0;
      this.mouseLookDelta.y = 0;
    } else {
      this.wasSpgMode = false;
      const mouseSens = this.isSniperMode ? 0.0014 : 0.0022;
      this.cameraYaw -= this.mouseLookDelta.x * mouseSens;
      this.cameraPitch = THREE.MathUtils.clamp(
        this.cameraPitch + this.mouseLookDelta.y * mouseSens,
        -0.42,
        0.78
      );
      this.mouseLookDelta.x = 0;
      this.mouseLookDelta.y = 0;
    }

    // Postmortem Spectator Mode when player tank is destroyed: freeze turret & follow alive allies
    if (!this.player.isAlive) {
      this.isSniperMode = false;
      this.sniperZoomLevel = 1;
      this.targetTankName = '';
      this.penetrationIndicator = 'none';
      this.isAimBlockedByUBN = false;
      this.isGunAiming = false;
      this.isOutsideGunArc = false;

      const curSpec = this.spectatingTargetId
        ? this.participants.find((p) => p.id === this.spectatingTargetId)
        : null;

      if (!curSpec || !curSpec.isAlive) {
        if (this.deathSpectateTimer > 0) {
          this.deathSpectateTimer -= dt;
        } else {
          this.cycleSpectator(1);
        }
      }

      const focusTank = this.spectatedTank || this.player;
      this.camera.fov = 60;
      this.camera.updateProjectionMatrix();

      const targetPos = this._v1.set(focusTank.x, focusTank.y + 3.0, focusTank.z);
      const camOffset = this._v2.set(
        Math.sin(this.cameraYaw) * Math.cos(this.cameraPitch) * this.cameraDistance,
        Math.sin(this.cameraPitch) * this.cameraDistance + 2.6,
        Math.cos(this.cameraYaw) * Math.cos(this.cameraPitch) * this.cameraDistance
      );

      const desiredCamPos = this._v3.copy(targetPos).add(camOffset);
      const terrainAtCam = this.terrain.getHeight(desiredCamPos.x, desiredCamPos.z) + 1.5;
      if (desiredCamPos.y < terrainAtCam) {
        desiredCamPos.y = terrainAtCam;
      }

      this.camera.position.copy(desiredCamPos);
      this.camera.lookAt(targetPos);
      return;
    }

    const playerMesh = this.tankMeshes.get(this.player.id);
    if (!playerMesh) return;

    const tankDef = this.player.tankDef;
    const installedTurret =
      tankDef.turrets.find((t) => t.id === tankDef.installedTurretId) || tankDef.turrets[0];

    const minRotX = -THREE.MathUtils.degToRad(tankDef.gunElevationDeg || 24);
    const maxRotX = THREE.MathUtils.degToRad(tankDef.gunDepressionDeg || 9);

    const turretMult =
      this.player.modules.turretRing === 'destroyed'
        ? 0.25
        : this.player.modules.turretRing === 'damaged'
        ? 0.55
        : 1.0;
    const gunnerMult = this.player.crew.gunner === 'injured' ? 0.8 : 1.0;
    const turretTraverseRate =
      THREE.MathUtils.degToRad(installedTurret.traverseSpeed || 38) * turretMult * gunnerMult;

    const rayTargets: THREE.Object3D[] = [this.terrain.terrainMesh];
    for (const enemy of this.participants) {
      if (!enemy.isAlive || enemy.team === 'green' || !enemy.isSpotted) continue;
      const bundle = this.tankMeshes.get(enemy.id);
      if (bundle) {
        rayTargets.push(bundle.hullGroup, bundle.turretGroup);
      }
    }

    if (isSpgOverhead) {
      // WoT Overhead Strategic Artillery View!
      const focusY = this.terrain.getHeight(this.spgAimX, this.spgAimZ);
      const camHeight = 96 / Math.max(1, this.sniperZoomLevel * 0.72);
      const camBack = 38 / Math.max(1, this.sniperZoomLevel * 0.72);

      this.camera.fov = 52;
      this.camera.updateProjectionMatrix();
      this.camera.position.set(
        this.spgAimX + Math.sin(this.cameraYaw) * camBack,
        focusY + camHeight,
        this.spgAimZ + Math.cos(this.cameraYaw) * camBack
      );
      this.camera.lookAt(this.spgAimX, focusY, this.spgAimZ);

      this._raycaster.setFromCamera(this._ndcCenter, this.camera);
      this._raycaster.near = 5.0;
      this._raycaster.far = 350;
      const hits = this._raycaster.intersectObjects(rayTargets, true);
      if (hits.length > 0) {
        this.aimTargetPoint.copy(hits[0].point);
      } else {
        this.aimTargetPoint.set(this.spgAimX, focusY, this.spgAimZ);
      }
    } else if (this.isSniperMode) {
      playerMesh.rootGroup.updateMatrixWorld(true);
      playerMesh.mantletGroup.getWorldPosition(this._v1);

      this.camera.position.set(this._v1.x, this._v1.y + 0.52, this._v1.z);
      this.camera.fov = 42 / this.sniperZoomLevel;
      this.camera.updateProjectionMatrix();

      const lookDir = this._v2.set(
        -Math.sin(this.cameraYaw) * Math.cos(this.cameraPitch),
        -Math.sin(this.cameraPitch),
        -Math.cos(this.cameraYaw) * Math.cos(this.cameraPitch)
      ).normalize();

      this._v3.copy(this.camera.position).addScaledVector(lookDir, 380);
      this.camera.lookAt(this._v3);

      this._raycaster.setFromCamera(this._ndcCenter, this.camera);
      this._raycaster.near = 6.0;
      this._raycaster.far = 550;
      const hits = this._raycaster.intersectObjects(rayTargets, true);
      if (hits.length > 0) {
        this.aimTargetPoint.copy(hits[0].point);
      } else {
        this.aimTargetPoint.copy(this._v3);
      }
    } else {
      this.camera.fov = 60;
      this.camera.updateProjectionMatrix();

      const targetPos = this._v1.set(this.player.x, this.player.y + 3.0, this.player.z);
      const camOffset = this._v2.set(
        Math.sin(this.cameraYaw) * Math.cos(this.cameraPitch) * this.cameraDistance,
        Math.sin(this.cameraPitch) * this.cameraDistance + 2.6,
        Math.cos(this.cameraYaw) * Math.cos(this.cameraPitch) * this.cameraDistance
      );

      const desiredCamPos = this._v3.copy(targetPos).add(camOffset);
      const terrainAtCam = this.terrain.getHeight(desiredCamPos.x, desiredCamPos.z) + 1.5;
      if (desiredCamPos.y < terrainAtCam) {
        desiredCamPos.y = terrainAtCam;
      }

      this.camera.position.copy(desiredCamPos);
      this.camera.lookAt(targetPos);

      this._raycaster.setFromCamera(this._ndcCenter, this.camera);
      this._raycaster.near = Math.max(4.0, this.cameraDistance * 0.72);
      this._raycaster.far = 550;

      const hits = this._raycaster.intersectObjects(rayTargets, true);
      const validHit = hits.find((h) => h.point.distanceTo(targetPos) >= 4.5);
      if (validHit) {
        this.aimTargetPoint.copy(validHit.point);
      } else {
        this._raycaster.ray.at(380, this.aimTargetPoint);
      }
    }

    // Unified Slope-Compensated Turret Yaw & Barrel Elevation
    playerMesh.rootGroup.updateMatrixWorld(true);
    const localAimInHull = playerMesh.hullGroup.worldToLocal(this._v2.copy(this.aimTargetPoint));
    const turretOffset = playerMesh.turretGroup.position;
    const rawRelAngle = Math.atan2(
      localAimInHull.x - turretOffset.x,
      localAimInHull.z - turretOffset.z
    );

    let targetRelAngle = rawRelAngle;
    this.isOutsideGunArc = false;
    if (tankDef.tankClass === 'destroyer') {
      targetRelAngle = THREE.MathUtils.clamp(rawRelAngle, -0.32, 0.32);
      this.isOutsideGunArc = Math.abs(rawRelAngle - targetRelAngle) > 0.015;
    } else if (isSPG) {
      targetRelAngle = THREE.MathUtils.clamp(rawRelAngle, -0.58, 0.58);
      this.isOutsideGunArc = Math.abs(rawRelAngle - targetRelAngle) > 0.015;
    }

    let yawDiff = targetRelAngle - this.player.turretRotationY;
    while (yawDiff > Math.PI) yawDiff -= Math.PI * 2;
    while (yawDiff < -Math.PI) yawDiff += Math.PI * 2;

    const rateMult = this.isSniperMode && !isSPG ? 1.35 : 1.0;
    if (Math.abs(yawDiff) > 0.003) {
      this.player.turretRotationY +=
        Math.sign(yawDiff) * Math.min(Math.abs(yawDiff), turretTraverseRate * rateMult * dt);
      while (this.player.turretRotationY > Math.PI) this.player.turretRotationY -= Math.PI * 2;
      while (this.player.turretRotationY < -Math.PI) this.player.turretRotationY += Math.PI * 2;
    }

    let unclampedYawErr = rawRelAngle - this.player.turretRotationY;
    while (unclampedYawErr > Math.PI) unclampedYawErr -= Math.PI * 2;
    while (unclampedYawErr < -Math.PI) unclampedYawErr += Math.PI * 2;

    playerMesh.turretGroup.rotation.y = this.player.turretRotationY;
    playerMesh.rootGroup.updateMatrixWorld(true);

    const localAimInTurret = playerMesh.turretGroup.worldToLocal(this._v2.copy(this.aimTargetPoint));
    const dy = localAimInTurret.y - playerMesh.mantletGroup.position.y;
    const dz = localAimInTurret.z - playerMesh.mantletGroup.position.z;
    const dx = localAimInTurret.x - playerMesh.mantletGroup.position.x;
    const horizDist = Math.max(1.0, Math.hypot(dx, dz));

    const g = 9.81 * 1.45;
    let desiredRotX: number;
    if (isSPG) {
      // Solve exact indirect-fire parabolic elevation angle for v = 118 m/s
      const v = 118;
      const v2 = v * v;
      const disc = v2 * v2 - g * (g * horizDist * horizDist + 2 * dy * v2);
      if (disc >= 0) {
        const pitchRad = Math.atan((v2 - Math.sqrt(disc)) / (g * horizDist));
        desiredRotX = -pitchRad;
      } else {
        desiredRotX = -THREE.MathUtils.degToRad(45);
      }
    } else {
      // Compensate ballistic gravity drop so aligned barrel lands directly on aimTargetPoint
      const curShell = this.player.activeShell;
      const v = curShell === 'APCR' ? 265 : curShell === 'HE' ? 165 : 210;
      const tFlight = horizDist / v;
      const dropComp = 0.5 * g * tFlight * tFlight;
      desiredRotX = -Math.atan2(dy + dropComp, horizDist);
    }

    const clampedRotX = THREE.MathUtils.clamp(desiredRotX, minRotX, maxRotX);
    this.isAimBlockedByUBN = Math.abs(desiredRotX - clampedRotX) > 0.025;
    this.player.gunElevation = THREE.MathUtils.damp(
      this.player.gunElevation,
      clampedRotX,
      isSPG ? 7.5 : this.isSniperMode ? 18 : 14,
      dt
    );
    playerMesh.mantletGroup.rotation.x = this.player.gunElevation;

    this.isGunAiming =
      Math.abs(unclampedYawErr) > (isSPG ? 0.055 : 0.045) ||
      Math.abs(clampedRotX - this.player.gunElevation) > (isSPG ? 0.04 : 0.035);

    this.updatePenetrationIndicator();
  }

  private updatePenetrationIndicator() {
    this._raycaster.setFromCamera(this._ndcCenter, this.camera);
    this._raycaster.near = 2.0;
    this._raycaster.far = 550;

    let foundTarget: BattleParticipant | null = null;
    let bestHit: THREE.Intersection | null = null;
    let bestDist = Infinity;

    for (const enemy of this.participants) {
      if (!enemy.isAlive || enemy.team === 'green' || !enemy.isSpotted) continue;
      const meshBundle = this.tankMeshes.get(enemy.id);
      if (!meshBundle) continue;

      const intersects = this._raycaster.intersectObjects(
        [meshBundle.hullGroup, meshBundle.turretGroup],
        true
      );
      if (intersects.length > 0 && intersects[0].distance < bestDist) {
        bestDist = intersects[0].distance;
        foundTarget = enemy;
        bestHit = intersects[0];
      }
    }

    if (foundTarget && bestHit) {
      const cameraDir = this._raycaster.ray.direction;
      let worldNormal: THREE.Vector3 | undefined;
      if (bestHit.face) {
        this._nMat.getNormalMatrix(bestHit.object.matrixWorld);
        worldNormal = this._v1.copy(bestHit.face.normal).applyMatrix3(this._nMat).normalize();
      }
      const bundle = this.tankMeshes.get(foundTarget.id);
      const zoneInfo = this.ballistics.getArmorZoneAtHit(
        foundTarget,
        bestHit.point,
        cameraDir,
        worldNormal,
        bestHit.object,
        this.player.activeShell,
        bundle
      );

      this.targetTankName = `${foundTarget.name} [${zoneInfo.zoneName}: ${zoneInfo.effectiveArmor}мм]`;

      const playerGun =
        this.player.tankDef.guns.find((g) => g.id === this.player.tankDef.installedGunId) ||
        this.player.tankDef.guns[0];

      const currentPen =
        this.player.activeShell === 'APCR'
          ? playerGun.penetrationAPCR
          : this.player.activeShell === 'HE'
          ? playerGun.penetrationAP * 0.45
          : playerGun.penetrationAP;

      const penRatio = currentPen / Math.max(1, zoneInfo.effectiveArmor);

      if (zoneInfo.isRicochet && this.player.activeShell !== 'HE') {
        this.penetrationIndicator = 'red';
      } else if (penRatio >= 1.15) {
        this.penetrationIndicator = 'green';
      } else if (penRatio >= 0.88) {
        this.penetrationIndicator = 'orange';
      } else {
        this.penetrationIndicator = 'red';
      }
    } else {
      this.penetrationIndicator = 'none';
      this.targetTankName = '';
    }
  }

  private updateSpotting(dt: number) {
    const playerDef = this.player.tankDef;
    const playerTurret =
      playerDef.turrets.find((t) => t.id === playerDef.installedTurretId) || playerDef.turrets[0];
    let playerViewRange = playerTurret.viewRange;
    if (playerDef.equippedGear.includes('optics')) playerViewRange *= 1.15;
    if (this.player.modules.optics === 'damaged') playerViewRange *= 0.65;
    if (this.player.crew.commander === 'injured') playerViewRange *= 0.85;

    for (const tank of this.participants) {
      if (!tank.isAlive) continue;

      if (tank.spotTimer > 0) {
        tank.spotTimer -= dt;
        if (tank.spotTimer <= 0) {
          tank.isSpotted = false;
        }
      }

      // WoT Concealment: Bushes + Camo Net + Wheeled/Light class camo (proxy spot 50m)
      const inBush = this.terrain.isPointInBush(tank.x, tank.z);
      const hasCamoNet = tank.tankDef.equippedGear.includes('camo_net');
      const isScoutClass =
        tank.tankDef.tankClass === 'wheeled' || tank.tankDef.tankClass === 'light';
      const isStationary = Math.abs(tank.speed) < 0.4;
      const baseCamo =
        (inBush ? 0.34 : 0) +
        (hasCamoNet && isStationary ? 0.16 : 0) +
        (isScoutClass ? 0.18 : tank.tankDef.tankClass === 'destroyer' ? 0.14 : 0);

      for (const observer of this.participants) {
        if (!observer.isAlive || observer.team === tank.team) continue;

        const obsTurret =
          observer.tankDef.turrets.find((t) => t.id === observer.tankDef.installedTurretId) ||
          observer.tankDef.turrets[0];
        let rawView = observer.isPlayer
          ? playerViewRange
          : obsTurret.viewRange * (observer.tankDef.equippedGear.includes('optics') ? 1.12 : 1.0);
        if (observer.modules.optics === 'damaged') rawView *= 0.65;

        const dist = Math.hypot(tank.x - observer.x, tank.z - observer.z);
        if (dist > rawView) continue;

        // Intermediate concealment bushes reduce spotting range (unless point-blank < 35m)
        const bushesBetween =
          dist > 35 ? this.terrain.countBushesBetween(observer.x, observer.z, tank.x, tank.z) : 0;
        const camoReduction = Math.min(0.72, baseCamo + bushesBetween * 0.14);
        const effectiveView = Math.max(40, rawView * (1 - camoReduction));

        if (dist <= effectiveView) {
          // Real Line-of-Sight: solid buildings, bunkers, rocks, and terrain ridges block spotting
          const hasLOS =
            dist < 14 ||
            this.terrain.hasLineOfSight(
              observer.x,
              observer.y + 1.9,
              observer.z,
              tank.x,
              tank.y + 1.5,
              tank.z
            );

          if (hasLOS) {
            const wasSpotted = tank.isSpotted;
            tank.isSpotted = true;
            tank.spotTimer = 7.5;

            if (!wasSpotted && observer.isPlayer && tank.team === 'red') {
              this.player.spottedCount++;
              this.effects.addBattleRibbon('spot', `Виявлено: ${tank.name}`);
            }
          }
        }
      }
    }
  }

  private updateBaseCapture(dt: number) {
    const greenBase = this.mapData.greenBase;
    const redBase = this.mapData.redBase;

    let greenInRedBase = 0;
    let redInGreenBase = 0;

    for (const tank of this.participants) {
      if (!tank.isAlive) continue;

      if (
        Math.hypot(tank.x - redBase.x, tank.z - redBase.z) <= redBase.radius &&
        tank.team === 'green'
      ) {
        greenInRedBase++;
        tank.baseCapturePoints += dt * 1.5;
      }

      if (
        Math.hypot(tank.x - greenBase.x, tank.z - greenBase.z) <= greenBase.radius &&
        tank.team === 'red'
      ) {
        redInGreenBase++;
        tank.baseCapturePoints += dt * 1.5;
      }
    }

    this.greenCapturingCount = greenInRedBase;
    this.redCapturingCount = redInGreenBase;

    if (greenInRedBase > 0) {
      this.greenCaptureProgress = Math.min(100, this.greenCaptureProgress + greenInRedBase * 1.2 * dt);
      if (this.greenCaptureProgress >= 100) {
        this.finishBattle('capture');
        return;
      }
    }

    if (redInGreenBase > 0) {
      this.redCaptureProgress = Math.min(100, this.redCaptureProgress + redInGreenBase * 1.2 * dt);
      const now = performance.now();
      if (now - this.lastBaseAlarmTime > 3200) {
        this.lastBaseAlarmTime = now;
        soundEngine.playBaseAlarm();
      }
      if (this.redCaptureProgress >= 100) {
        this.finishBattle('capture');
        return;
      }
    }
  }

  private checkBattleStatus() {
    const aliveGreen = this.participants.filter((p) => p.team === 'green' && p.isAlive).length;
    const aliveRed = this.participants.filter((p) => p.team === 'red' && p.isAlive).length;

    if (aliveRed === 0 || aliveGreen === 0) {
      this.finishBattle('annihilation');
    }
  }

  private finishBattle(reason: 'annihilation' | 'capture' | 'timeout') {
    if (this.isBattleOver) return;
    this.isBattleOver = true;

    const aliveGreen = this.participants.filter((p) => p.team === 'green' && p.isAlive).length;
    const aliveRed = this.participants.filter((p) => p.team === 'red' && p.isAlive).length;

    let result: 'victory' | 'defeat' | 'draw' = 'draw';
    if (reason === 'capture') {
      result = this.greenCaptureProgress >= 100 ? 'victory' : 'defeat';
    } else if (reason === 'annihilation') {
      result = aliveRed === 0 ? 'victory' : 'defeat';
    } else {
      result = aliveGreen > aliveRed ? 'victory' : aliveRed > aliveGreen ? 'defeat' : 'draw';
    }

    const victoryBonus = result === 'victory' ? 2.0 : result === 'draw' ? 1.0 : 0.6;
    const creditsEarned = Math.round(
      (this.player.damageDealt * 25 +
        this.player.kills * 4500 +
        this.player.spottedCount * 800 +
        this.player.baseCapturePoints * 120 +
        12000) *
        victoryBonus
    );

    const xpEarned = Math.round(
      (this.player.damageDealt * 1.8 +
        this.player.kills * 350 +
        this.player.spottedCount * 120 +
        this.player.baseCapturePoints * 25 +
        800) *
        victoryBonus
    );

    this.battleSummary = {
      result,
      reason,
      durationSeconds: Math.round(600 - this.battleTimeRemaining),
      greenScore: 15 - aliveRed,
      redScore: 15 - aliveGreen,
      creditsEarned,
      xpEarned,
      playerStats: {
        damageDealt: this.player.damageDealt,
        kills: this.player.kills,
        spotted: this.player.spottedCount,
        damageBlocked: this.player.damageBlocked,
        shotsFired: this.playerShotsFired,
        shotsHit: this.playerShotsHit,
        penetrations: this.playerPenetrations,
        capturePoints: Math.round(this.player.baseCapturePoints),
      },
      teamRoster: [...this.participants],
    };

    if (this.onBattleEndCallback) {
      this.onBattleEndCallback(this.battleSummary);
    }
  }

  public dispose() {
    this.ballistics.dispose();
    this.effects.dispose();
    this.terrain.dispose();

    for (const bundle of this.tankMeshes.values()) {
      this.scene.remove(bundle.rootGroup);
      disposeTank3D(bundle);
    }
    this.tankMeshes.clear();
  }
}
