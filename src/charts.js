// The two charts of the dashboard, and the tooltip they share. Plain SVG.
// Lines are neutral; the accent colour always and only means "a record".

import { h, svg } from './dom.js';
import { niceTicks } from './stats.js';

// ---- tooltip --------------------------------------------------------------

// A mouse shows it by hovering and opens with a click. A finger can't hover, so
// a first tap shows it and a second tap on the same spot opens.

const tip = h('div', { class: 'tip', hidden: true, 'aria-hidden': 'true' });
let owner = null; // the element the tooltip is about
let release = null; // called when it goes away
let touch = false; // the last press was not a mouse

addEventListener(
  'pointerdown',
  (e) => {
    touch = e.pointerType !== 'mouse';
    if (touch && !owner?.contains(e.target)) hideTip();
  },
  true,
);
addEventListener('scroll', () => hideTip(), { capture: true, passive: true });

/** Show lines of text above a point on screen. The first line is the value. */
function showTip(el, x, y, [value, ...rest], onhide) {
  if (owner !== el) hideTip();
  [owner, release] = [el, onhide];
  if (!tip.isConnected) document.body.append(tip);
  tip.replaceChildren(h('strong', {}, value), ...rest.filter(Boolean).map((t) => h('span', {}, t)));
  tip.hidden = false;
  const { width, height } = tip.getBoundingClientRect();
  const left = Math.min(innerWidth - width - 8, Math.max(8, x - width / 2));
  const top = y - height - 12 < 8 ? y + 16 : y - height - 12;
  tip.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
}

export function hideTip() {
  tip.hidden = true;
  const done = release;
  [owner, release] = [null, null];
  done?.();
}

/** Tooltip and click action for a mark that is its own target. */
export function withTip(el, lines, open) {
  const show = () => {
    const r = el.getBoundingClientRect();
    showTip(el, r.left + r.width / 2, r.top, lines());
  };
  el.addEventListener('pointerenter', (e) => e.pointerType === 'mouse' && show());
  el.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && hideTip());
  el.addEventListener('click', (e) => {
    if (e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    if (touch && owner !== el) return show();
    hideTip();
    open();
  });
  return el;
}

// ---- charts ---------------------------------------------------------------

const line = (pts) => pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)}`).join('');

/** A word-sized trend. `record`: the last workout set a record. */
export function sparkline(points, { from, to, record, width = 150, height = 30 }) {
  const pad = 5;
  const values = points.map((p) => p.value);
  const [min, max] = [Math.min(...values), Math.max(...values)];
  const x = (t) => pad + ((t - from) / (to - from || 1)) * (width - 2 * pad);
  const y = (v) => (max === min ? height / 2 : height - pad - ((v - min) / (max - min)) * (height - 2 * pad));
  const pts = points.map((p) => [x(p.at), y(p.value)]);
  const [ex, ey] = pts.at(-1);
  return svg(
    'svg',
    { class: 'spark', viewBox: `0 0 ${width} ${height}`, width, height, 'aria-hidden': 'true' },
    svg('path', { class: 'spark-line', d: line(pts) }),
    svg('circle', { class: record ? 'dot record' : 'dot', cx: ex, cy: ey, r: 3.5 }),
  );
}

/** Month labels that fit: about one per 64 px. */
function monthTicks(from, to, width) {
  const start = new Date(from);
  const months = [];
  for (let i = 1; ; i++) {
    const at = new Date(start.getFullYear(), start.getMonth() + i, 1).getTime();
    if (at > to) break;
    months.push(at);
  }
  const every = [1, 2, 3, 6, 12, 24, 60].find((n) => (months.length / n) * 64 <= width) ?? 120;
  return months.filter((at) => {
    const d = new Date(at);
    return (d.getFullYear() * 12 + d.getMonth()) % every === 0;
  });
}

function monthLabel(at, i) {
  const d = new Date(at);
  const year = i === 0 || d.getMonth() === 0;
  return d.toLocaleDateString(undefined, year ? { month: 'short', year: 'numeric' } : { month: 'short' });
}

/**
 * Line over time with a crosshair that snaps to the nearest workout.
 *   points  [{ at, value, record, lines }], oldest first; lines = tooltip text
 *   label   what the chart shows, for screen readers
 *   onpick  called with a point when it is clicked (or Enter is pressed)
 */
export function lineChart({ points, label, fmt = String, height = 260, onpick }) {
  const box = h('div', { class: 'chart', tabindex: '0', role: 'img', 'aria-label': label });
  const m = { top: 12, right: 14, bottom: 28, left: 52 };
  box.style.height = `${height}px`;
  let spots = [];
  let current = -1;
  let cross = null;

  function draw(width) {
    const values = points.map((p) => p.value);
    const ticks = niceTicks(Math.min(...values), Math.max(...values));
    const [lo, hi] = [ticks[0], ticks.at(-1)];
    let [from, to] = [points[0].at, points.at(-1).at];
    if (from === to) [from, to] = [from - 7 * 86400000, to + 7 * 86400000];
    const x = (t) => m.left + 6 + ((t - from) / (to - from)) * (width - m.left - m.right - 12);
    const y = (v) => height - m.bottom - ((v - lo) / (hi - lo)) * (height - m.top - m.bottom);
    spots = points.map((p) => [x(p.at), y(p.value)]);

    // Past a certain density only records and the last workout keep a dot.
    const roomy = (width - m.left - m.right) / points.length > 13;
    const dots = points
      .map((p, i) => ({ p, i }))
      .filter(({ p, i }) => roomy || p.record || i === points.length - 1)
      .sort((a, b) => !!a.p.record - !!b.p.record);

    cross = svg(
      'g',
      { class: 'cross', visibility: 'hidden' },
      svg('line', { y1: m.top, y2: height - m.bottom }),
      svg('circle', { r: 6 }),
    );
    box.replaceChildren(
      svg(
        'svg',
        { width, height, viewBox: `0 0 ${width} ${height}`, 'aria-hidden': 'true' },
        ticks.map((v) => [
          svg('line', { class: 'grid', x1: m.left, x2: width - m.right, y1: y(v), y2: y(v) }),
          svg('text', { class: 'tick', x: m.left - 10, y: y(v) + 4, 'text-anchor': 'end' }, fmt(v)),
        ]),
        monthTicks(from, to, width - m.left - m.right)
          .filter((at) => x(at) < width - m.right - 24)
          .map((at, i) =>
            svg('text', { class: 'tick', x: x(at), y: height - 6, 'text-anchor': 'middle' }, monthLabel(at, i)),
          ),
        svg('path', { class: 'line', d: line(spots) }),
        dots.map(({ p, i }) =>
          svg('circle', { class: p.record ? 'dot record' : 'dot', cx: spots[i][0], cy: spots[i][1], r: 4 }),
        ),
        cross,
      ),
    );
    current = -1;
  }

  const unselect = () => {
    current = -1;
    cross?.setAttribute('visibility', 'hidden');
  };

  function select(i) {
    if (i < 0) return hideTip();
    const [x, y] = spots[i];
    cross.setAttribute('visibility', 'visible');
    const [rule, ring] = cross.children;
    rule.setAttribute('x1', x);
    rule.setAttribute('x2', x);
    ring.setAttribute('cx', x);
    ring.setAttribute('cy', y);
    const r = box.getBoundingClientRect();
    showTip(box, r.left + x, r.top + y, points[i].lines, unselect);
    current = i;
  }

  const nearest = (clientX) => {
    const x = clientX - box.getBoundingClientRect().left;
    let best = 0;
    spots.forEach(([sx], i) => {
      if (Math.abs(sx - x) < Math.abs(spots[best][0] - x)) best = i;
    });
    return best;
  };
  box.addEventListener('pointermove', (e) => select(nearest(e.clientX)));
  box.addEventListener('pointerleave', (e) => e.pointerType === 'mouse' && select(-1));
  box.addEventListener('blur', () => owner === box && select(-1));
  let pressed = -1; // what was selected when the press began
  box.addEventListener('pointerdown', () => (pressed = current), true);
  box.addEventListener('click', (e) => {
    const i = nearest(e.clientX);
    if (touch && i !== pressed) return select(i);
    hideTip();
    onpick?.(points[i]);
  });
  box.addEventListener('keydown', (e) => {
    const from = current < 0 ? points.length : current;
    if (e.key === 'ArrowLeft') select(Math.max(0, from - 1));
    else if (e.key === 'ArrowRight') select(Math.min(points.length - 1, from + 1));
    else if (e.key === 'Escape') select(-1);
    else if (e.key === 'Enter' && current >= 0) onpick?.(points[current]);
    else return;
    e.preventDefault();
  });

  // Drawn at its real width, so text and strokes are never scaled.
  let drawn = 0;
  new ResizeObserver(([entry]) => {
    const width = Math.floor(entry.contentRect.width);
    if (width > 0 && width !== drawn) draw((drawn = width));
  }).observe(box);
  return box;
}
