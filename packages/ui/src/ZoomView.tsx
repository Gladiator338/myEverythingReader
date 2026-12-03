import { useEffect, useRef, useState } from 'react';

/**
 * Pinch / ctrl+wheel / double-tap zoom and drag-to-pan for one image.
 * At scale 1 it stays out of the way, so taps still reach the page-turn zones.
 */
export default function ZoomView({ src, alt, className, fit = 'page', onTap }: { src: string; alt?: string; className?: string; fit?: 'page' | 'width' | 'height'; onTap?(e: React.PointerEvent): void }) {
  const [t, setT] = useState({ s: 1, x: 0, y: 0 });
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ d: number; s: number } | null>(null);
  const drag = useRef<{ x: number; y: number; tx: number; ty: number; moved: boolean } | null>(null);
  const lastTap = useRef(0);

  useEffect(() => setT({ s: 1, x: 0, y: 0 }), [src]);

  const clampS = (s: number) => Math.min(6, Math.max(1, s));
  const onPointerDown = (e: React.PointerEvent) => {
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      pinch.current = { d: Math.hypot(a.x - b.x, a.y - b.y), s: t.s };
    } else {
      drag.current = { x: e.clientX, y: e.clientY, tx: t.x, ty: t.y, moved: false };
    }
    if (t.s > 1) (e.target as Element).setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch.current && pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      const s = clampS((pinch.current.s * Math.hypot(a.x - b.x, a.y - b.y)) / pinch.current.d);
      setT((p) => ({ ...p, s, ...(s === 1 ? { x: 0, y: 0 } : {}) }));
    } else if (drag.current) {
      const dx = e.clientX - drag.current.x;
      const dy = e.clientY - drag.current.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) drag.current.moved = true;
      if (t.s > 1) setT((p) => ({ ...p, x: drag.current!.tx + dx, y: drag.current!.ty + dy }));
    }
  };
  const onPointerUp = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
    if (pointers.current.size < 2) pinch.current = null;
    const d = drag.current;
    drag.current = null;
    if (!d || d.moved) return;
    const now = Date.now();
    if (now - lastTap.current < 300) {
      // double tap: toggle 2.5x around the tap point
      lastTap.current = 0;
      setT((p) => (p.s > 1 ? { s: 1, x: 0, y: 0 } : { s: 2.5, x: 0, y: 0 }));
      return;
    }
    lastTap.current = now;
    if (t.s === 1) onTap?.(e);
  };
  const onWheel = (e: React.WheelEvent) => {
    if (!e.ctrlKey && t.s === 1) return; // let normal scrolling happen
    e.preventDefault();
    if (e.ctrlKey) setT((p) => ({ ...p, s: clampS(p.s * (e.deltaY < 0 ? 1.1 : 0.9)), ...(p.s <= 1.05 && e.deltaY > 0 ? { x: 0, y: 0 } : {}) }));
    else setT((p) => ({ ...p, x: p.x - e.deltaX, y: p.y - e.deltaY }));
  };

  return (
    <div
      className={`zoom-view fit-${fit} ${t.s > 1 ? 'zoomed' : ''} ${className ?? ''}`}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onWheel={onWheel}
    >
      <img src={src} alt={alt ?? ''} draggable={false} style={{ transform: `translate(${t.x}px, ${t.y}px) scale(${t.s})` }} />
    </div>
  );
}
