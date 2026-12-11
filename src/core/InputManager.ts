/**
 * 2D movement input vector normalized to unit circle when diagonal.
 */
export interface MoveAxes {
  x: number;
  y: number;
}

/**
 * Accumulated pointer delta since the previous frame.
 */
export interface PointerDelta {
  x: number;
  y: number;
}

/**
 * Centralized keyboard, mouse, and pointer-lock input handler.
 * Designed for both third-person character/vehicle control and UI queries.
 */
export class InputManager {
  private readonly keysDown = new Set<string>();
  private readonly keysPressed = new Set<string>();
  private readonly keysReleased = new Set<string>();

  private readonly mouseButtonsDown = new Set<number>();
  private readonly mouseButtonsPressed = new Set<number>();
  private readonly mouseButtonsReleased = new Set<number>();

  private pointerDeltaX = 0;
  private pointerDeltaY = 0;
  private wheelDeltaY = 0;
  private _isPointerLocked = false;
  private targetElement: HTMLElement | null = null;

  /**
   * Binds DOM event listeners to the window and target canvas element.
   */
  public attach(target: HTMLElement): void {
    if (this.targetElement) {
      this.detach();
    }

    this.targetElement = target;

    window.addEventListener('keydown', this.handleKeyDown);
    window.addEventListener('keyup', this.handleKeyUp);
    window.addEventListener('blur', this.handleBlur);
    window.addEventListener('mouseup', this.handleMouseUp);

    target.addEventListener('mousedown', this.handleMouseDown);
    target.addEventListener('mousemove', this.handleMouseMove);
    target.addEventListener('wheel', this.handleWheel, { passive: true });
    target.addEventListener('contextmenu', this.handleContextMenu);
    document.addEventListener('pointerlockchange', this.handlePointerLockChange);
  }

  /**
   * Removes all registered DOM event listeners and clears transient state.
   */
  public detach(): void {
    window.removeEventListener('keydown', this.handleKeyDown);
    window.removeEventListener('keyup', this.handleKeyUp);
    window.removeEventListener('blur', this.handleBlur);
    window.removeEventListener('mouseup', this.handleMouseUp);

    if (this.targetElement) {
      this.targetElement.removeEventListener('mousedown', this.handleMouseDown);
      this.targetElement.removeEventListener('mousemove', this.handleMouseMove);
      this.targetElement.removeEventListener('wheel', this.handleWheel);
      this.targetElement.removeEventListener('contextmenu', this.handleContextMenu);
      this.targetElement = null;
    }

    document.removeEventListener('pointerlockchange', this.handlePointerLockChange);
    this.resetAll();
  }

  /**
   * Clears per-frame edge states (just-pressed/released keys, mouse deltas, wheel).
   * Should be called once at the end of each render frame.
   */
  public endFrame(): void {
    this.keysPressed.clear();
    this.keysReleased.clear();
    this.mouseButtonsPressed.clear();
    this.mouseButtonsReleased.clear();
    this.pointerDeltaX = 0;
    this.pointerDeltaY = 0;
    this.wheelDeltaY = 0;
  }

  /**
   * Returns true while the specified KeyboardEvent.code is held down.
   */
  public isKeyDown(code: string): boolean {
    return this.keysDown.has(code);
  }

  /**
   * Returns true only on the frame the specified key transitioned to down.
   */
  public wasKeyPressed(code: string): boolean {
    return this.keysPressed.has(code);
  }

  /**
   * Returns true only on the frame the specified key transitioned to up.
   */
  public wasKeyReleased(code: string): boolean {
    return this.keysReleased.has(code);
  }

  /**
   * Returns true while the specified mouse button index (0 = left, 1 = middle, 2 = right) is held.
   */
  public isMouseButtonDown(button: number): boolean {
    return this.mouseButtonsDown.has(button);
  }

  /**
   * Returns true only on the frame the specified mouse button was pressed.
   */
  public wasMouseButtonPressed(button: number): boolean {
    return this.mouseButtonsPressed.has(button);
  }

  /**
   * Returns true only on the frame the specified mouse button was released.
   */
  public wasMouseButtonReleased(button: number): boolean {
    return this.mouseButtonsReleased.has(button);
  }

  /**
   * Returns accumulated mouse movement in pixels for the current frame.
   */
  public getPointerDelta(): PointerDelta {
    return { x: this.pointerDeltaX, y: this.pointerDeltaY };
  }

  /**
   * Returns accumulated vertical mouse wheel delta for the current frame.
   */
  public getWheelDelta(): number {
    return this.wheelDeltaY;
  }

  /**
   * Indicates whether the pointer is currently locked to the target element.
   */
  public get isPointerLocked(): boolean {
    return this._isPointerLocked;
  }

  /**
   * Requests browser pointer lock on the attached canvas/target element.
   */
  public requestPointerLock(): void {
    if (this.targetElement && document.pointerLockElement !== this.targetElement) {
      try {
        const result = this.targetElement.requestPointerLock() as unknown as Promise<void> | undefined;
        if (result && typeof result.catch === 'function') {
          result.catch(() => {
            // Pointer lock may be blocked in sandboxed iframe environments.
          });
        }
      } catch {
        // Ignore synchronous pointer lock errors.
      }
    }
  }

  /**
   * Exits browser pointer lock if active.
   */
  public exitPointerLock(): void {
    if (document.pointerLockElement) {
      try {
        document.exitPointerLock();
      } catch {
        // Ignore pointer lock exit errors.
      }
    }
  }

  /**
   * Computes standard WASD / Arrow movement axes in range [-1, 1],
   * normalized so diagonal movement never exceeds magnitude 1.
   * x: right (+1) / left (-1), y: forward (+1) / backward (-1).
   */
  public getMoveAxes(): MoveAxes {
    let x = 0;
    let y = 0;

    if (this.isKeyDown('KeyD') || this.isKeyDown('ArrowRight')) x += 1;
    if (this.isKeyDown('KeyA') || this.isKeyDown('ArrowLeft')) x -= 1;
    if (this.isKeyDown('KeyW') || this.isKeyDown('ArrowUp')) y += 1;
    if (this.isKeyDown('KeyS') || this.isKeyDown('ArrowDown')) y -= 1;

    const lenSq = x * x + y * y;
    if (lenSq > 1) {
      const invLen = 1 / Math.sqrt(lenSq);
      x *= invLen;
      y *= invLen;
    }

    return { x, y };
  }

  private resetAll(): void {
    this.keysDown.clear();
    this.keysPressed.clear();
    this.keysReleased.clear();
    this.mouseButtonsDown.clear();
    this.mouseButtonsPressed.clear();
    this.mouseButtonsReleased.clear();
    this.pointerDeltaX = 0;
    this.pointerDeltaY = 0;
    this.wheelDeltaY = 0;
    this._isPointerLocked = false;
  }

  private readonly handleKeyDown = (event: KeyboardEvent): void => {
    // Ignore auto-repeat events so `wasKeyPressed` fires once per physical press.
    if (event.repeat) {
      return;
    }
    if (!this.keysDown.has(event.code)) {
      this.keysPressed.add(event.code);
    }
    this.keysDown.add(event.code);
  };

  private readonly handleKeyUp = (event: KeyboardEvent): void => {
    if (this.keysDown.delete(event.code)) {
      this.keysReleased.add(event.code);
    }
  };

  private readonly handleMouseDown = (event: MouseEvent): void => {
    if (!this.mouseButtonsDown.has(event.button)) {
      this.mouseButtonsPressed.add(event.button);
    }
    this.mouseButtonsDown.add(event.button);
  };

  private readonly handleMouseUp = (event: MouseEvent): void => {
    if (this.mouseButtonsDown.delete(event.button)) {
      this.mouseButtonsReleased.add(event.button);
    }
  };

  private readonly handleMouseMove = (event: MouseEvent): void => {
    this.pointerDeltaX += event.movementX;
    this.pointerDeltaY += event.movementY;
  };

  private readonly handleWheel = (event: WheelEvent): void => {
    this.wheelDeltaY += event.deltaY;
  };

  private readonly handleContextMenu = (event: MouseEvent): void => {
    event.preventDefault();
  };

  private readonly handlePointerLockChange = (): void => {
    this._isPointerLocked =
      this.targetElement !== null && document.pointerLockElement === this.targetElement;
  };

  private readonly handleBlur = (): void => {
    // Clear held inputs on window focus loss to prevent stuck movement keys.
    this.keysDown.clear();
    this.mouseButtonsDown.clear();
  };
}
