/** Canvas2D backend for the display list. ~60 lines: this is everything a port has to rewrite. */
import type { Cmd } from '../core/scene.ts';

export const FONT = '"SF Mono", ui-monospace, "JetBrains Mono", Menlo, Consolas, monospace';
export const font = (size: number, bold?: boolean, family = FONT): string => `${bold ? 600 : 400} ${size}px ${family}`;

export function paint(ctx: CanvasRenderingContext2D, cmds: readonly Cmd[], w: number, h: number, dpr: number, clear: boolean, family = FONT): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (clear) ctx.clearRect(0, 0, w, h);
  ctx.textBaseline = 'middle';
  for (const c of cmds) {
    switch (c.t) {
      case 'rects':
        ctx.fillStyle = c.fill;
        for (let i = 0; i < c.d.length; i += 4) ctx.fillRect(c.d[i], c.d[i + 1], c.d[i + 2], c.d[i + 3]);
        break;
      case 'lines': {
        ctx.strokeStyle = c.stroke;
        ctx.lineWidth = c.width;
        ctx.setLineDash(c.dash ?? []);
        ctx.beginPath();
        // Half-pixel offset keeps 1px axis-aligned lines crisp.
        const o = (c.width * dpr) % 2 === 1 ? 0.5 / dpr : 0;
        for (let i = 0; i < c.d.length; i += 4) {
          const v = c.d[i] === c.d[i + 2];
          ctx.moveTo(c.d[i] + (v ? o : 0), c.d[i + 1] + (v ? 0 : o));
          ctx.lineTo(c.d[i + 2] + (v ? o : 0), c.d[i + 3] + (v ? 0 : o));
        }
        ctx.stroke();
        ctx.setLineDash([]);
        break;
      }
      case 'poly': {
        const d = c.d;
        ctx.beginPath();
        ctx.moveTo(d[0], d[1]);
        for (let i = 2; i < d.length; i += 2) ctx.lineTo(d[i], d[i + 1]);
        if (c.fillTo !== undefined && c.grad) {
          const top = ctx.createLinearGradient(0, 0, 0, c.fillTo);
          top.addColorStop(0, c.grad[0]);
          top.addColorStop(1, c.grad[1]);
          const fill = new Path2D();
          fill.moveTo(d[0], c.fillTo);
          for (let i = 0; i < d.length; i += 2) fill.lineTo(d[i], d[i + 1]);
          fill.lineTo(d[d.length - 2], c.fillTo);
          ctx.fillStyle = top;
          ctx.fill(fill);
        }
        ctx.strokeStyle = c.stroke;
        ctx.lineWidth = c.width;
        ctx.lineJoin = 'round';
        ctx.stroke();
        break;
      }
      case 'rrect':
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(c.x, c.y, c.w, c.h, c.r);
        else ctx.rect(c.x, c.y, c.w, c.h);
        if (c.fill) {
          ctx.fillStyle = c.fill;
          ctx.fill();
        }
        if (c.stroke) {
          ctx.strokeStyle = c.stroke;
          ctx.lineWidth = 1;
          ctx.stroke();
        }
        break;
      case 'text':
        ctx.font = font(c.size, c.bold, family);
        ctx.fillStyle = c.color;
        ctx.textAlign = c.align === 'c' ? 'center' : c.align === 'r' ? 'right' : 'left';
        ctx.fillText(c.s, c.x, c.y);
        break;
      case 'push':
        ctx.save();
        ctx.globalAlpha *= c.alpha;
        ctx.transform(c.a, 0, 0, c.c, c.b, c.d);
        break;
      case 'pop':
        ctx.restore();
        break;
      case 'clip':
        ctx.save();
        ctx.beginPath();
        ctx.rect(c.x, c.y, c.w, c.h);
        ctx.clip();
        break;
      case 'unclip':
        ctx.restore();
        ctx.textBaseline = 'middle';
        break;
    }
  }
}
