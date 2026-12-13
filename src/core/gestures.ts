/**
 * Pointer streams -> model actions. Platform-neutral: the host only forwards
 * (id, x, y, kind) tuples in chart-local pixels, and lends a timer for long-press.
 *
 *  mouse   move = crosshair · drag = pan · wheel = zoom at cursor · shift-drag = lens
 *          drag price axis = scale price · drag time axis = zoom time · dbl-click axis = reset
 *  touch   drag = pan with inertia · two fingers = pinch zoom + pan
 *          long-press then drag = scrub the crosshair · tap = pin/unpin the crosshair
 *  lens tool (any pointer): drag selects a range
 */
import type { ChartModel } from './model.ts';

export interface Timer {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

export type PointerKind = 'mouse' | 'touch' | 'pen';
type Mode = 'none' | 'pan' | 'price' | 'time' | 'pinch' | 'scrub' | 'lens' | 'hit';

interface Pt {
  x: number;
  y: number;
  x0: number;
  y0: number;
}

const SLOP = 8;
const LONG_PRESS_MS = 380;

export class Gestures {
  private pts = new Map<number, Pt>();
  private mode: Mode = 'none';
  private moved = false;
  private hitId: string | null = null;
  private press: unknown = null;
  private pinchDist = 0;
  private pinchX = 0;
  private vel = 0;
  private lastT = 0;
  private sticky = false;
  private readonly m: ChartModel;
  private readonly timer: Timer;

  constructor(m: ChartModel, timer: Timer) {
    this.m = m;
    this.timer = timer;
  }

  private region(x: number, y: number): 'plot' | 'price' | 'time' {
    return y >= this.m.plotH ? 'time' : x >= this.m.plotW ? 'price' : 'plot';
  }

  private cancelPress(): void {
    if (this.press !== null) this.timer.clear(this.press);
    this.press = null;
  }

  down(id: number, x: number, y: number, kind: PointerKind, shift = false): void {
    const m = this.m;
    this.pts.set(id, { x, y, x0: x, y0: y });
    m.fling(0);
    this.cancelPress();
    if (this.pts.size === 2) {
      const [a, b] = [...this.pts.values()];
      this.mode = 'pinch';
      this.pinchDist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      this.pinchX = (a.x + b.x) / 2;
      m.clearCross();
      return;
    }
    if (this.pts.size > 2) return;
    this.moved = false;
    this.vel = 0;
    this.lastT = m.env.now();
    this.hitId = m.hitAt(x, y);
    if (this.hitId) this.mode = 'hit';
    else if (m.compact) this.mode = 'scrub';
    else {
      const r = this.region(x, y);
      if (r !== 'plot') this.mode = r;
      else if (shift || m.tool === 'lens') {
        this.mode = 'lens';
        m.clearCross();
        m.lensStart(x);
      } else {
        this.mode = 'pan';
        if (kind !== 'mouse')
          this.press = this.timer.set(() => {
            this.press = null;
            if (this.mode === 'pan' && !this.moved) {
              this.mode = 'scrub';
              this.sticky = false;
              m.setCross(x, y);
            }
          }, LONG_PRESS_MS);
      }
    }
    if (this.mode === 'scrub') m.setCross(x, y);
  }

  move(id: number, x: number, y: number, kind: PointerKind): void {
    const m = this.m;
    const p = this.pts.get(id);
    if (!p) {
      // hover
      if (kind === 'mouse') {
        if (this.region(x, y) === 'plot' || m.compact) m.setCross(x, y);
        else m.clearCross();
      }
      return;
    }
    const dx = x - p.x;
    const dy = y - p.y;
    p.x = x;
    p.y = y;
    if (!this.moved && Math.hypot(x - p.x0, y - p.y0) > SLOP) {
      this.moved = true;
      this.cancelPress();
    }
    switch (this.mode) {
      case 'pan': {
        if (!this.moved && kind !== 'mouse') return; // wait out the slop so a long-press can still win
        const now = m.env.now();
        const dt = Math.max(1, now - this.lastT);
        this.lastT = now;
        this.vel = this.vel * 0.7 + (dx / dt) * 0.3;
        m.pan(dx);
        m.panPrice(dy);
        if (kind === 'mouse') m.setCross(x, y);
        else if (!this.sticky) m.clearCross();
        break;
      }
      case 'price':
        m.scalePrice(Math.exp(dy * 0.006));
        break;
      case 'time':
        m.zoomAt(m.plotW, Math.exp(dx * 0.006));
        break;
      case 'pinch': {
        const [a, b] = [...this.pts.values()];
        const dist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
        const cx = (a.x + b.x) / 2;
        m.zoomAt(cx, dist / this.pinchDist);
        m.pan(cx - this.pinchX);
        this.pinchDist = dist;
        this.pinchX = cx;
        break;
      }
      case 'scrub':
        m.setCross(x, Math.min(y, m.plotH - 1));
        break;
      case 'lens':
        m.lensMove(x);
        break;
    }
  }

  up(id: number, kind: PointerKind): void {
    const m = this.m;
    const p = this.pts.get(id);
    if (!p) return;
    this.pts.delete(id);
    this.cancelPress();
    const mode = this.mode;
    if (mode === 'pinch') {
      // The remaining finger carries on as a pan.
      this.mode = this.pts.size === 1 ? 'pan' : 'none';
      this.moved = true;
      this.vel = 0;
      return;
    }
    if (this.pts.size) return;
    this.mode = 'none';
    if (mode === 'hit') {
      if (this.hitId && m.hitAt(p.x, p.y) === this.hitId) m.hit(this.hitId);
    } else if (mode === 'lens') m.lensEnd();
    else if (mode === 'scrub') {
      if (kind !== 'mouse') m.clearCross();
    } else if (mode === 'pan') {
      if (this.moved) {
        // Kinetic scrolling is a touch idiom; a mouse release stops dead.
        if (kind !== 'mouse' && m.env.now() - this.lastT < 80) m.fling(this.vel);
      } else if (kind !== 'mouse') {
        // tap: pin the crosshair on that bar, tap again to release
        this.sticky = !this.sticky;
        if (this.sticky) m.setCross(p.x, p.y);
        else m.clearCross();
      }
    }
  }

  cancel(id: number): void {
    this.pts.delete(id);
    this.cancelPress();
    if (!this.pts.size) {
      if (this.mode === 'lens') this.m.lensEnd();
      this.mode = 'none';
    }
  }

  leave(): void {
    if (!this.pts.size && !this.sticky) this.m.clearCross();
  }

  /** `pinch` = the platform says this wheel event is a zoom gesture (ctrl+wheel / trackpad pinch). */
  wheel(x: number, y: number, dx: number, dy: number, pinch: boolean): void {
    const m = this.m;
    if (m.compact) return;
    if (this.region(x, y) === 'price') return m.scalePrice(Math.exp(dy * 0.002), y);
    if (pinch) m.zoomAt(x, Math.exp(-dy * 0.012));
    else if (Math.abs(dx) > Math.abs(dy)) m.pan(-dx);
    else m.zoomAt(x, Math.exp(-dy * 0.0018));
  }

  doubleTap(x: number, y: number): void {
    const r = this.region(x, y);
    if (r === 'price') this.m.resetPrice();
    else if (r === 'time') this.m.goLive();
  }

  /** Returns true when the key was handled (the host then prevents default). */
  key(k: string): boolean {
    const m = this.m;
    switch (k) {
      case 'ArrowLeft':
        m.pan(m.spacing * 5);
        return true;
      case 'ArrowRight':
        m.pan(-m.spacing * 5);
        return true;
      case '+':
      case '=':
        m.zoomAt(m.plotW / 2, 1.2);
        return true;
      case '-':
        m.zoomAt(m.plotW / 2, 1 / 1.2);
        return true;
      case 'End':
        m.goLive();
        return true;
      case 'Home':
        m.fit();
        return true;
      case 'Escape':
        m.clearLens();
        m.clearCross();
        this.sticky = false;
        return true;
    }
    return false;
  }

  dispose(): void {
    this.cancelPress();
    this.pts.clear();
    this.mode = 'none';
  }
}
