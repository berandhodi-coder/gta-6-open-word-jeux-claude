import type { CarTelemetry } from '../vehicles/Car.ts';
import type { MissionHudState } from '../missions/MissionTypes.ts';

/**
 * Snapshot of player, camera, vehicle, world, and mission state rendered by the HUD.
 */
export interface HudState {
  stamina: number;
  maxStamina: number;
  isSprinting: boolean;
  isGrounded: boolean;
  isAiming: boolean;
  isPointerLocked: boolean;
  canEnterVehicle: boolean;
  isDriving: boolean;
  carTelemetry: CarTelemetry | null;
  fps: number;
  loadedChunks: number;
  timeOfDay: number;
  mission?: MissionHudState | null;
  trafficInfo?: {
    vehicleCount: number;
    pedestrianCount: number;
    totalEntities: number;
  };
}

function formatClock(totalSeconds: number): string {
  const safe = Math.max(0, Math.ceil(totalSeconds));
  const minutes = Math.floor(safe / 60);
  const seconds = safe % 60;
  return `${minutes}:${String(seconds).padStart(2, '0')}`;
}

/**
 * Lightweight DOM HUD overlay displaying stamina, pointer-lock status,
 * aim reticle, vehicle entry prompt, speedometer, FPS, loaded chunks, and in-game time.
 */
export class HudOverlay {
  private readonly root: HTMLDivElement;
  private readonly pointerHint: HTMLDivElement;
  private readonly controlsLine: HTMLDivElement;

  private readonly statsPanel: HTMLDivElement;
  private readonly fpsLabel: HTMLSpanElement;
  private readonly chunksLabel: HTMLSpanElement;
  private readonly timeLabel: HTMLSpanElement;
  private readonly trafficLabel: HTMLSpanElement;
  private lastState: HudState = {
    stamina: 100,
    maxStamina: 100,
    isSprinting: false,
    isGrounded: true,
    isAiming: false,
    isPointerLocked: false,
    canEnterVehicle: false,
    isDriving: false,
    carTelemetry: null,
    fps: 0,
    loadedChunks: 0,
    timeOfDay: 12,
    mission: null,
  };

  private readonly staminaContainer: HTMLDivElement;
  private readonly staminaFill: HTMLDivElement;
  private readonly staminaLabel: HTMLSpanElement;

  private readonly interactPrompt: HTMLDivElement;
  private readonly crosshair: HTMLDivElement;

  private readonly speedoContainer: HTMLDivElement;
  private readonly speedValue: HTMLSpanElement;
  private readonly speedBadge: HTMLSpanElement;

  private readonly missionPanel: HTMLDivElement;
  private readonly missionTitle: HTMLDivElement;
  private readonly missionObjective: HTMLDivElement;
  private readonly missionMeta: HTMLDivElement;
  private readonly missionFeedback: HTMLDivElement;

  constructor() {
    this.root = document.createElement('div');
    this.root.style.position = 'fixed';
    this.root.style.inset = '0';
    this.root.style.pointerEvents = 'none';
    this.root.style.fontFamily =
      'system-ui, -apple-system, Segoe UI, Roboto, sans-serif';
    this.root.style.color = '#f4f7fb';
    this.root.style.userSelect = 'none';

    // Top-left controls & pointer-lock banner
    const infoPanel = document.createElement('div');
    infoPanel.style.position = 'absolute';
    infoPanel.style.top = '16px';
    infoPanel.style.left = '16px';
    infoPanel.style.padding = '10px 14px';
    infoPanel.style.borderRadius = '8px';
    infoPanel.style.background = 'rgba(12, 16, 23, 0.72)';
    infoPanel.style.backdropFilter = 'blur(6px)';
    infoPanel.style.border = '1px solid rgba(255, 255, 255, 0.12)';
    infoPanel.style.fontSize = '13px';
    infoPanel.style.lineHeight = '1.45';

    this.pointerHint = document.createElement('div');
    this.pointerHint.style.fontWeight = '600';
    this.pointerHint.style.marginBottom = '4px';
    this.pointerHint.style.color = '#ffd166';
    this.pointerHint.textContent = 'Click viewport to lock mouse (ESC to unlock)';

    this.controlsLine = document.createElement('div');
    this.controlsLine.style.color = 'rgba(244, 247, 251, 0.86)';
    this.controlsLine.textContent =
      'WASD Move · Shift Sprint · Space Jump · RMB Aim · F Enter Car · M Mission · R Reset Cube';

    infoPanel.appendChild(this.pointerHint);
    infoPanel.appendChild(this.controlsLine);

    // Top-right stats panel (FPS, Chunks, Time)
    this.statsPanel = document.createElement('div');
    this.statsPanel.style.position = 'absolute';
    this.statsPanel.style.top = '16px';
    this.statsPanel.style.right = '16px';
    this.statsPanel.style.display = 'flex';
    this.statsPanel.style.gap = '10px';
    this.statsPanel.style.padding = '8px 14px';
    this.statsPanel.style.borderRadius = '8px';
    this.statsPanel.style.background = 'rgba(12, 16, 23, 0.75)';
    this.statsPanel.style.backdropFilter = 'blur(6px)';
    this.statsPanel.style.border = '1px solid rgba(255, 255, 255, 0.12)';
    this.statsPanel.style.fontSize = '12px';
    this.statsPanel.style.fontWeight = '600';
    this.statsPanel.style.letterSpacing = '0.04em';

    this.fpsLabel = document.createElement('span');
    this.chunksLabel = document.createElement('span');
    this.timeLabel = document.createElement('span');
    this.trafficLabel = document.createElement('span');
    this.trafficLabel.style.display = 'none';

    this.statsPanel.appendChild(this.fpsLabel);
    this.statsPanel.appendChild(this.chunksLabel);
    this.statsPanel.appendChild(this.timeLabel);
    this.statsPanel.appendChild(this.trafficLabel);

    // Bottom-left stamina bar (shown on foot)
    this.staminaContainer = document.createElement('div');
    this.staminaContainer.style.position = 'absolute';
    this.staminaContainer.style.bottom = '210px';
    this.staminaContainer.style.left = '20px';
    this.staminaContainer.style.width = '200px';
    this.staminaContainer.style.padding = '8px 12px';
    this.staminaContainer.style.borderRadius = '8px';
    this.staminaContainer.style.background = 'rgba(12, 16, 23, 0.72)';
    this.staminaContainer.style.backdropFilter = 'blur(6px)';
    this.staminaContainer.style.border = '1px solid rgba(255, 255, 255, 0.12)';

    const staminaHeader = document.createElement('div');
    staminaHeader.style.display = 'flex';
    staminaHeader.style.justifyContent = 'space-between';
    staminaHeader.style.fontSize = '12px';
    staminaHeader.style.marginBottom = '6px';

    const title = document.createElement('span');
    title.textContent = 'STAMINA';
    title.style.letterSpacing = '0.06em';
    title.style.fontWeight = '600';

    this.staminaLabel = document.createElement('span');
    this.staminaLabel.textContent = '100%';

    staminaHeader.appendChild(title);
    staminaHeader.appendChild(this.staminaLabel);

    const track = document.createElement('div');
    track.style.width = '100%';
    track.style.height = '8px';
    track.style.borderRadius = '999px';
    track.style.background = 'rgba(255, 255, 255, 0.14)';
    track.style.overflow = 'hidden';

    this.staminaFill = document.createElement('div');
    this.staminaFill.style.width = '100%';
    this.staminaFill.style.height = '100%';
    this.staminaFill.style.background = '#38bdf8';
    this.staminaFill.style.transition = 'background-color 120ms ease';

    track.appendChild(this.staminaFill);
    this.staminaContainer.appendChild(staminaHeader);
    this.staminaContainer.appendChild(track);

    // Bottom-right speedometer (shown while driving)
    this.speedoContainer = document.createElement('div');
    this.speedoContainer.style.position = 'absolute';
    this.speedoContainer.style.bottom = '20px';
    this.speedoContainer.style.right = '20px';
    this.speedoContainer.style.minWidth = '160px';
    this.speedoContainer.style.padding = '10px 16px';
    this.speedoContainer.style.borderRadius = '10px';
    this.speedoContainer.style.background = 'rgba(12, 16, 23, 0.78)';
    this.speedoContainer.style.backdropFilter = 'blur(6px)';
    this.speedoContainer.style.border = '1px solid rgba(255, 255, 255, 0.14)';
    this.speedoContainer.style.display = 'none';
    this.speedoContainer.style.alignItems = 'baseline';
    this.speedoContainer.style.justifyContent = 'space-between';
    this.speedoContainer.style.gap = '12px';

    const speedNumWrap = document.createElement('div');
    this.speedValue = document.createElement('span');
    this.speedValue.style.fontSize = '32px';
    this.speedValue.style.fontWeight = '700';
    this.speedValue.style.fontVariantNumeric = 'tabular-nums';
    this.speedValue.textContent = '0';

    const speedUnit = document.createElement('span');
    speedUnit.style.fontSize = '12px';
    speedUnit.style.marginLeft = '4px';
    speedUnit.style.color = 'rgba(244, 247, 251, 0.7)';
    speedUnit.textContent = 'KM/H';

    speedNumWrap.appendChild(this.speedValue);
    speedNumWrap.appendChild(speedUnit);

    this.speedBadge = document.createElement('span');
    this.speedBadge.style.fontSize = '11px';
    this.speedBadge.style.fontWeight = '700';
    this.speedBadge.style.letterSpacing = '0.08em';
    this.speedBadge.style.padding = '3px 7px';
    this.speedBadge.style.borderRadius = '4px';
    this.speedBadge.style.background = 'rgba(56, 189, 248, 0.2)';
    this.speedBadge.style.color = '#7dd3fc';
    this.speedBadge.textContent = 'DRIVE';

    this.speedoContainer.appendChild(speedNumWrap);
    this.speedoContainer.appendChild(this.speedBadge);

    // Lower-center interaction prompt ("Press F to drive")
    this.interactPrompt = document.createElement('div');
    this.interactPrompt.style.position = 'absolute';
    this.interactPrompt.style.bottom = '96px';
    this.interactPrompt.style.left = '50%';
    this.interactPrompt.style.transform = 'translateX(-50%)';
    this.interactPrompt.style.padding = '8px 16px';
    this.interactPrompt.style.borderRadius = '999px';
    this.interactPrompt.style.background = 'rgba(12, 16, 23, 0.84)';
    this.interactPrompt.style.backdropFilter = 'blur(6px)';
    this.interactPrompt.style.border = '1px solid rgba(255, 209, 102, 0.45)';
    this.interactPrompt.style.fontSize = '14px';
    this.interactPrompt.style.fontWeight = '600';
    this.interactPrompt.style.color = '#ffd166';
    this.interactPrompt.style.display = 'none';
    this.interactPrompt.textContent = 'Press F to drive';

    // Center screen aim reticle (visible while holding Right Mouse Button on foot)
    this.crosshair = document.createElement('div');
    this.crosshair.style.position = 'absolute';
    this.crosshair.style.top = '50%';
    this.crosshair.style.left = '50%';
    this.crosshair.style.width = '8px';
    this.crosshair.style.height = '8px';
    this.crosshair.style.transform = 'translate(-50%, -50%)';
    this.crosshair.style.borderRadius = '50%';
    this.crosshair.style.background = 'rgba(255, 255, 255, 0.92)';
    this.crosshair.style.boxShadow = '0 0 0 2px rgba(0, 0, 0, 0.45)';
    this.crosshair.style.opacity = '0';
    this.crosshair.style.transition = 'opacity 100ms ease';

    // Top-center mission panel (title, objective, timer, feedback)
    this.missionPanel = document.createElement('div');
    this.missionPanel.style.position = 'absolute';
    this.missionPanel.style.top = '16px';
    this.missionPanel.style.left = '50%';
    this.missionPanel.style.transform = 'translateX(-50%)';
    this.missionPanel.style.minWidth = '280px';
    this.missionPanel.style.maxWidth = '420px';
    this.missionPanel.style.padding = '10px 16px';
    this.missionPanel.style.borderRadius = '10px';
    this.missionPanel.style.background = 'rgba(12, 16, 23, 0.8)';
    this.missionPanel.style.backdropFilter = 'blur(6px)';
    this.missionPanel.style.border = '1px solid rgba(255, 255, 255, 0.14)';
    this.missionPanel.style.textAlign = 'center';
    this.missionPanel.style.display = 'none';

    this.missionTitle = document.createElement('div');
    this.missionTitle.style.fontSize = '15px';
    this.missionTitle.style.fontWeight = '700';
    this.missionTitle.style.letterSpacing = '0.03em';
    this.missionTitle.style.marginBottom = '3px';

    this.missionObjective = document.createElement('div');
    this.missionObjective.style.fontSize = '12px';
    this.missionObjective.style.color = 'rgba(244, 247, 251, 0.82)';
    this.missionObjective.style.marginBottom = '4px';

    this.missionMeta = document.createElement('div');
    this.missionMeta.style.fontSize = '12px';
    this.missionMeta.style.fontWeight = '700';
    this.missionMeta.style.letterSpacing = '0.06em';
    this.missionMeta.style.color = '#7dd3fc';

    this.missionFeedback = document.createElement('div');
    this.missionFeedback.style.fontSize = '13px';
    this.missionFeedback.style.fontWeight = '700';
    this.missionFeedback.style.marginTop = '4px';
    this.missionFeedback.style.display = 'none';

    this.missionPanel.appendChild(this.missionTitle);
    this.missionPanel.appendChild(this.missionObjective);
    this.missionPanel.appendChild(this.missionMeta);
    this.missionPanel.appendChild(this.missionFeedback);

    this.root.appendChild(infoPanel);
    this.root.appendChild(this.statsPanel);
    this.root.appendChild(this.missionPanel);
    this.root.appendChild(this.staminaContainer);
    this.root.appendChild(this.speedoContainer);
    this.root.appendChild(this.interactPrompt);
    this.root.appendChild(this.crosshair);
    document.body.appendChild(this.root);
  }

  /**
   * Updates HUD elements from current player/camera/vehicle/world state.
   */
  public update(state: HudState): void {
    this.lastState = state;
    this.updateMissionPanel(state.mission ?? null);

    this.pointerHint.textContent = state.isPointerLocked
      ? 'Mouse locked · Move mouse to orbit (ESC to unlock)'
      : 'Click viewport to lock mouse (ESC to unlock)';
    this.pointerHint.style.color = state.isPointerLocked ? '#86efac' : '#ffd166';

    // Update stats panel
    this.fpsLabel.textContent = `${Math.round(state.fps)} FPS`;
    this.chunksLabel.textContent = `Chunks: ${state.loadedChunks}`;
    const hours = Math.floor(state.timeOfDay);
    const minutes = Math.floor((state.timeOfDay - hours) * 60);
    this.timeLabel.textContent = `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
    if (state.trafficInfo) {
      this.trafficLabel.style.display = 'inline';
      this.trafficLabel.textContent = `AI: ${state.trafficInfo.vehicleCount}c/${state.trafficInfo.pedestrianCount}p`;
    } else {
      this.trafficLabel.style.display = 'none';
    }

    if (state.isDriving && state.carTelemetry) {
      this.controlsLine.textContent =
        'W/S Accelerate & Brake/Reverse · A/D Steer · Space Handbrake/Drift · F Exit Car · M Mission · R Reset Cube';
      this.staminaContainer.style.display = 'none';
      this.interactPrompt.style.display = 'none';
      this.crosshair.style.opacity = '0';

      this.speedoContainer.style.display = 'flex';
      this.speedValue.textContent = String(state.carTelemetry.speedKmh);

      if (state.carTelemetry.isDrifting) {
        this.speedBadge.textContent = 'DRIFT';
        this.speedBadge.style.background = 'rgba(249, 115, 22, 0.25)';
        this.speedBadge.style.color = '#fdba74';
      } else if (state.carTelemetry.isBraking) {
        this.speedBadge.textContent = 'BRAKE';
        this.speedBadge.style.background = 'rgba(239, 68, 68, 0.25)';
        this.speedBadge.style.color = '#fca5a5';
      } else if (state.carTelemetry.isReversing) {
        this.speedBadge.textContent = 'REV';
        this.speedBadge.style.background = 'rgba(234, 179, 8, 0.25)';
        this.speedBadge.style.color = '#fde047';
      } else {
        this.speedBadge.textContent = 'DRIVE';
        this.speedBadge.style.background = 'rgba(56, 189, 248, 0.2)';
        this.speedBadge.style.color = '#7dd3fc';
      }
      return;
    }

    this.controlsLine.textContent =
      'WASD Move · Shift Sprint · Space Jump · RMB Aim · F Enter Car · M Mission · R Reset Cube';
    this.speedoContainer.style.display = 'none';
    this.staminaContainer.style.display = 'block';

    const pct = Math.max(0, Math.min(100, (state.stamina / state.maxStamina) * 100));
    this.staminaFill.style.width = `${pct.toFixed(1)}%`;
    this.staminaFill.style.background =
      pct < 20 ? '#f97316' : state.isSprinting ? '#60a5fa' : '#38bdf8';
    this.staminaLabel.textContent = `${Math.round(pct)}% · ${state.isGrounded ? 'GROUND' : 'AIR'}`;

    this.interactPrompt.style.display = state.canEnterVehicle ? 'block' : 'none';
    this.crosshair.style.opacity = state.isAiming ? '1' : '0';
  }

  private updateMissionPanel(mission: MissionHudState | null): void {
    if (!mission) {
      this.missionPanel.style.display = 'none';
      return;
    }

    this.missionPanel.style.display = 'block';
    this.missionTitle.textContent = mission.title;

    let objective = mission.objective;
    if (mission.checkpointTotal > 0) {
      const current = Math.min(mission.checkpointIndex + 1, mission.checkpointTotal);
      objective += ` (${current}/${mission.checkpointTotal})`;
    }
    this.missionObjective.textContent = objective;

    const meta: string[] = [];
    if (mission.status === 'Active') {
      meta.push('ACTIVE');
      this.missionMeta.style.color = '#7dd3fc';
    } else if (mission.status === 'Completed') {
      meta.push('COMPLETED');
      this.missionMeta.style.color = '#86efac';
    } else if (mission.status === 'Failed') {
      meta.push('FAILED');
      this.missionMeta.style.color = '#fca5a5';
    } else {
      this.missionMeta.style.color = 'rgba(244, 247, 251, 0.6)';
    }

    if (mission.timeRemainingSec !== null && mission.status === 'Active') {
      meta.push(`⏱ ${formatClock(mission.timeRemainingSec)}`);
    }
    this.missionMeta.textContent = meta.join('  ·  ');

    if (mission.feedback) {
      this.missionFeedback.style.display = 'block';
      this.missionFeedback.textContent = mission.feedback;
      this.missionFeedback.style.color =
        mission.feedbackKind === 'failed' ? '#fca5a5' : '#86efac';
    } else {
      this.missionFeedback.style.display = 'none';
    }
  }

  /**
   * Gets the current HUD state for external updates (e.g., TrafficAIController).
   */
  public getState(): HudState {
    return { ...this.lastState };
  }

  /**
   * Removes HUD DOM elements from the document.
   */
  public dispose(): void {
    this.root.remove();
  }
}
