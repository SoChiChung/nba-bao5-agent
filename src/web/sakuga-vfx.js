/**
 * Sakuga VFX Interactive Component Suite (Zero-Dependency Vanilla JS + 2D Canvas + Spring Physics)
 * Inspired by https://sakuga-vfx.vercel.app/gallery/
 * Components included:
 *  - Katana Select (seam-slice slash + fanned dropdown synced 2-way with native <select>)
 *  - Liquid Pull-to-Refresh (elastic gooey SVG droplet pull / click snap wired to #recalculate)
 *  - Flash Stack (Itano corkscrew contrail notification stack synced with #toast)
 *  - Bento Composer (modular quick-mode preset pills + bouncy bento workbench)
 *  - Cel Burst / Shards / Kira Sparkles / Brake Dust / 1-Frame Impact Invert
 * Palette: 60% #B8B3FF (Lavender) · 30% #1D1A4A (Indigo Ink) · 10% #FF5FA8 (Hot Pink) + #FCF7EC (Cream)
 */

const PALETTE = {
  ink: '#1D1A4A',
  lavender: '#B8B3FF',
  violet: '#7B73F0',
  pink: '#FF5FA8',
  cream: '#FFFDF7',
  butter: '#FFE680',
};

const REDUCED = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

class Spring {
  constructor(x = 0, k = 320, d = 22) {
    this.x = x;
    this.v = 0;
    this.to = x;
    this.k = k;
    this.d = d;
  }
  step(dt) {
    if (!(dt > 0)) return this.x;
    const steps = Math.max(1, Math.ceil(dt / 0.008));
    const h = dt / steps;
    for (let i = 0; i < steps; i++) {
      this.v += (-this.k * (this.x - this.to) - this.d * this.v) * h;
      this.x += this.v * h;
    }
    return this.x;
  }
  settled() {
    return Math.abs(this.x - this.to) < 0.001 && Math.abs(this.v) < 0.002;
  }
}

class SakugaFXEngine {
  constructor() {
    this.particles = [];
    this.springs = new Set();
    this.raf = null;
    this.lastT = 0;
    this.canvas = null;
    this.ctx = null;
  }

  ensureCanvas() {
    if (this.canvas) return this.ctx;
    const c = document.createElement('canvas');
    c.className = 'sakuga-fx';
    c.setAttribute('aria-hidden', 'true');
    document.body.appendChild(c);
    this.canvas = c;
    this.ctx = c.getContext('2d');
    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      c.width = Math.floor(window.innerWidth * dpr);
      c.height = Math.floor(window.innerHeight * dpr);
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    window.addEventListener('resize', resize, { passive: true });
    return this.ctx;
  }

  wake() {
    if (this.raf) return;
    this.lastT = performance.now();
    const tick = (now) => {
      const dt = Math.min(0.05, (now - this.lastT) / 1000);
      this.lastT = now;
      for (const item of [...this.springs]) {
        if (!item.step(dt)) this.springs.delete(item);
      }
      if (this.canvas && this.ctx) {
        this.ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        for (let i = this.particles.length - 1; i >= 0; i--) {
          const p = this.particles[i];
          p.t += dt;
          if (p.t >= p.dur) {
            this.particles.splice(i, 1);
            continue;
          }
          p.draw(this.ctx, p.t / p.dur, dt);
        }
      }
      if (this.particles.length || this.springs.size) {
        this.raf = requestAnimationFrame(tick);
      } else {
        this.raf = null;
      }
    };
    this.raf = requestAnimationFrame(tick);
  }

  /** Two-tone cel burst: hot-pink pins + jagged lavender star + warm cream expanding ring */
  burst(x, y, { scale = 1, spikes = 9 } = {}) {
    if (REDUCED()) return;
    this.ensureCanvas();
    const rot = Math.random() * Math.PI * 2;
    const radii = Array.from({ length: spikes * 2 }, (_, i) => (i % 2 === 0 ? 1 : 0.44 + Math.random() * 0.14));
    this.particles.push({
      t: 0,
      dur: 0.42,
      draw(ctx, u) {
        const ease = 1 - Math.pow(1 - u, 3);
        const alpha = u < 0.72 ? 1 : Math.max(0, 1 - (u - 0.72) / 0.28);
        const outerR = (18 + ease * 46) * scale;
        const innerCut = Math.max(0, (u - 0.22) / 0.78) * outerR * 0.88;
        ctx.save();
        ctx.translate(x, y);
        ctx.rotate(rot + u * 0.28);
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = PALETTE.pink;
        ctx.lineWidth = Math.max(1.5, 3.2 * (1 - u * 0.65));
        ctx.lineCap = 'round';
        for (let i = 0; i < 6; i++) {
          const a = (i / 6) * Math.PI * 2 + 0.3;
          ctx.beginPath();
          ctx.moveTo(Math.cos(a) * outerR * (0.55 + u * 0.35), Math.sin(a) * outerR * (0.55 + u * 0.35));
          ctx.lineTo(Math.cos(a) * outerR * (1.05 + u * 0.45), Math.sin(a) * outerR * (1.05 + u * 0.45));
          ctx.stroke();
        }
        ctx.beginPath();
        for (let i = 0; i < radii.length; i++) {
          const a = (i / radii.length) * Math.PI * 2;
          const r = outerR * radii[i];
          if (i === 0) ctx.moveTo(Math.cos(a) * r, Math.sin(a) * r);
          else ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        }
        ctx.closePath();
        ctx.fillStyle = PALETTE.lavender;
        ctx.fill();
        ctx.strokeStyle = PALETTE.ink;
        ctx.lineWidth = 2.2;
        ctx.lineJoin = 'round';
        ctx.stroke();
        if (innerCut > 2) {
          ctx.beginPath();
          ctx.arc(0, 0, innerCut, 0, Math.PI * 2);
          ctx.fillStyle = PALETTE.cream;
          ctx.fill();
        }
        ctx.restore();
      },
    });
    this.wake();
  }

  /** Katana Seam Slash across a Select trigger */
  seamSlash(x0, y0, width) {
    if (REDUCED()) return;
    this.ensureCanvas();
    const span = Math.max(90, Math.min(340, width + 36));
    this.particles.push({
      t: 0,
      dur: 0.34,
      draw(ctx, u) {
        const ease = 1 - Math.pow(1 - u, 3);
        const alpha = u < 0.6 ? 1 : Math.max(0, 1 - (u - 0.6) / 0.4);
        const tail = Math.max(0, (u - 0.18) / 0.82);
        const sx = x0 - 18 + tail * span;
        const ex = x0 - 18 + ease * span;
        ctx.save();
        ctx.globalAlpha = alpha;
        // Outer lavender crescent
        ctx.beginPath();
        ctx.moveTo(sx, y0 + 2);
        ctx.quadraticCurveTo((sx + ex) / 2, y0 - 14 * (1 - u * 0.5), ex, y0 - 2);
        ctx.quadraticCurveTo((sx + ex) / 2, y0 + 5, sx, y0 + 2);
        ctx.closePath();
        ctx.fillStyle = PALETTE.lavender;
        ctx.fill();
        ctx.strokeStyle = PALETTE.ink;
        ctx.lineWidth = 2;
        ctx.stroke();
        // Hot-pink razor edge
        ctx.beginPath();
        ctx.moveTo(sx + 6, y0);
        ctx.quadraticCurveTo((sx + ex) / 2, y0 - 9 * (1 - u * 0.4), ex, y0 - 2);
        ctx.strokeStyle = PALETTE.pink;
        ctx.lineWidth = 3.2 * (1 - u * 0.5);
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.restore();
      },
    });
    this.wake();
  }

  /** Liquid Splash Droplets for Liquid Pull-to-Refresh */
  liquidSplash(x, y) {
    if (REDUCED()) return;
    this.ensureCanvas();
    for (let i = 0; i < 10; i++) {
      const a = -Math.PI + (i / 9) * Math.PI + (Math.random() - 0.5) * 0.25;
      const spd = 90 + Math.random() * 140;
      const vx = Math.cos(a) * spd;
      let vy = Math.sin(a) * spd - 45;
      let px = x;
      let py = y;
      const r0 = 5 + Math.random() * 6;
      const fill = i % 3 === 0 ? PALETTE.pink : PALETTE.lavender;
      this.particles.push({
        t: 0,
        dur: 0.52,
        draw(ctx, u, dt) {
          px += vx * dt;
          vy += 420 * dt;
          py += vy * dt;
          const r = r0 * (1 - u * 0.85);
          if (r <= 0.6) return;
          ctx.save();
          ctx.beginPath();
          ctx.arc(px, py, r, 0, Math.PI * 2);
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = PALETTE.ink;
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.restore();
        },
      });
    }
    this.wake();
  }

  /** Itano Corkscrew Contrail for Flash Stack Notifications */
  itanoContrail(x, y) {
    if (REDUCED()) return;
    this.ensureCanvas();
    const startX = window.innerWidth + 30;
    const startY = y + 36;
    this.particles.push({
      t: 0,
      dur: 0.48,
      draw(ctx, u) {
        const alpha = 1 - u;
        ctx.save();
        ctx.globalAlpha = alpha;
        ctx.beginPath();
        const segs = 24;
        for (let i = 0; i <= segs; i++) {
          const p = i / segs;
          if (p > Math.min(1, u * 1.45)) break;
          const cx = startX + (x - startX) * p;
          const cy = startY + (y - startY) * p + Math.sin(p * Math.PI * 5 + u * 8) * 10 * (1 - p);
          if (i === 0) ctx.moveTo(cx, cy);
          else ctx.lineTo(cx, cy);
        }
        ctx.strokeStyle = PALETTE.lavender;
        ctx.lineWidth = 6 * (1 - u * 0.5);
        ctx.lineCap = 'round';
        ctx.stroke();
        ctx.strokeStyle = PALETTE.pink;
        ctx.lineWidth = 2.4 * (1 - u * 0.5);
        ctx.stroke();
        ctx.restore();
      },
    });
    this.wake();
  }

  /** 4-point hand-drawn anime sparkle (kira) */
  kira(x, y, { count = 4, spread = 42, color = PALETTE.pink } = {}) {
    if (REDUCED()) return;
    this.ensureCanvas();
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + Math.random() * 0.7;
      const dist = (0.45 + Math.random() * 0.75) * spread;
      const sx = x + Math.cos(a) * dist;
      const sy = y + Math.sin(a) * dist;
      const maxSize = 6 + Math.random() * 7;
      const fill = i % 2 === 0 ? color : PALETTE.lavender;
      const delay = i * 0.035;
      this.particles.push({
        t: -delay,
        dur: 0.48,
        draw(ctx, u) {
          if (u < 0) return;
          const s = u < 0.35 ? (u / 0.35) * maxSize : (1 - (u - 0.35) / 0.65) * maxSize;
          if (s <= 0.4) return;
          ctx.save();
          ctx.translate(sx, sy - u * 10);
          ctx.rotate(u * 0.9);
          ctx.beginPath();
          ctx.moveTo(0, -s);
          ctx.quadraticCurveTo(s * 0.18, -s * 0.18, s, 0);
          ctx.quadraticCurveTo(s * 0.18, s * 0.18, 0, s);
          ctx.quadraticCurveTo(-s * 0.18, s * 0.18, -s, 0);
          ctx.quadraticCurveTo(-s * 0.18, -s * 0.18, 0, -s);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = PALETTE.ink;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.restore();
        },
      });
    }
    this.wake();
  }

  /** Cel shards popping outward */
  shards(x, y, { count = 8 } = {}) {
    if (REDUCED()) return;
    this.ensureCanvas();
    const fills = [PALETTE.lavender, PALETTE.pink, PALETTE.cream, PALETTE.butter];
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.5;
      const speed = 95 + Math.random() * 140;
      const vx = Math.cos(a) * speed;
      let curVy = Math.sin(a) * speed - 35;
      const size = 5 + Math.random() * 6;
      const fill = fills[i % fills.length];
      const spin = (Math.random() - 0.5) * 10;
      let px = x;
      let py = y;
      let ang = Math.random() * Math.PI;
      this.particles.push({
        t: 0,
        dur: 0.52,
        draw(ctx, u, dt) {
          px += vx * dt * (1 - u * 0.45);
          curVy += 380 * dt;
          py += curVy * dt;
          ang += spin * dt;
          const sc = Math.max(0, 1 - Math.pow(u, 2.2));
          ctx.save();
          ctx.translate(px, py);
          ctx.rotate(ang);
          ctx.scale(sc, sc);
          ctx.beginPath();
          ctx.moveTo(-size, -size * 0.45);
          ctx.lineTo(size * 0.85, -size * 0.25);
          ctx.lineTo(size * 0.2, size * 0.85);
          ctx.closePath();
          ctx.fillStyle = fill;
          ctx.fill();
          ctx.strokeStyle = PALETTE.ink;
          ctx.lineWidth = 1.6;
          ctx.lineJoin = 'round';
          ctx.stroke();
          ctx.restore();
        },
      });
    }
    this.wake();
  }

  /** Brake-dust puff cloud for tab switching */
  puff(x, y, { dir = 1 } = {}) {
    if (REDUCED()) return;
    this.ensureCanvas();
    for (let i = 0; i < 4; i++) {
      const vx = dir * (28 + Math.random() * 44);
      const vy = -12 - Math.random() * 24;
      const r0 = 4 + Math.random() * 5;
      let px = x + (Math.random() - 0.5) * 18;
      let py = y + (Math.random() - 0.5) * 10;
      this.particles.push({
        t: 0,
        dur: 0.36,
        draw(ctx, u, dt) {
          px += vx * dt * (1 - u * 0.7);
          py += vy * dt;
          const r = r0 * (1 + u * 0.75) * (1 - u * 0.85);
          if (r <= 0.5) return;
          ctx.save();
          ctx.globalAlpha = 1 - u;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, Math.PI * 2);
          ctx.fillStyle = i % 2 === 0 ? PALETTE.cream : PALETTE.lavender;
          ctx.fill();
          ctx.strokeStyle = PALETTE.ink;
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.restore();
        },
      });
    }
    this.wake();
  }

  /** Volume-preserving Sakuga squash & stretch spring */
  squash(el, { pop = 1.07, tilt = 2.2 } = {}) {
    if (REDUCED() || !el) return;
    const s = new Spring(0.88, 420, 20);
    const p = new Spring(pop, 360, 18);
    const r = new Spring((Math.random() > 0.5 ? 1 : -1) * tilt, 340, 19);
    s.to = 1;
    p.to = 1;
    r.to = 0;
    const anim = {
      step(dt) {
        const y = s.step(dt);
        const pv = p.step(dt);
        const rv = r.step(dt);
        const sx = (1 + (1 - y) * 0.55) * pv;
        const sy = y * pv;
        el.style.transform = `rotate(${rv.toFixed(2)}deg) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
        if (s.settled() && p.settled() && r.settled()) {
          el.style.transform = '';
          return false;
        }
        return true;
      },
    };
    this.springs.add(anim);
    this.wake();
  }
}

const fx = new SakugaFXEngine();

/* ==========================================================================
   1. FLASH STACK (<sakuga-notify-stack> style notification deck)
   ========================================================================== */
function initFlashStack() {
  let host = document.getElementById('sakuga-flash-stack');
  if (!host) {
    host = document.createElement('div');
    host.id = 'sakuga-flash-stack';
    host.className = 'sk-flash-stack';
    host.setAttribute('aria-live', 'polite');
    document.body.appendChild(host);
  }

  const pushCard = (message, { kind = 'info', ttl = 4200 } = {}) => {
    const text = String(message ?? '').trim();
    if (!text) return;
    const card = document.createElement('div');
    card.className = `sk-flash-card is-${kind}`;
    card.innerHTML = `<span class="sk-flash-tag">${kind === 'action' ? 'POW!' : 'NOTE'}</span><span class="sk-flash-msg"></span><button type="button" class="sk-flash-close" aria-label="关闭通知">×</button>`;
    card.querySelector('.sk-flash-msg').textContent = text;
    host.prepend(card);

    while (host.children.length > 4) host.lastElementChild?.remove();

    requestAnimationFrame(() => {
      card.classList.add('is-in');
      const rect = card.getBoundingClientRect();
      fx.itanoContrail(rect.left + 16, rect.top + rect.height / 2);
      fx.kira(rect.left + 20, rect.top + rect.height / 2, { count: 3, spread: 24, color: PALETTE.pink });
    });

    const dismiss = () => {
      if (!card.isConnected) return;
      const rect = card.getBoundingClientRect();
      fx.puff(rect.right - 20, rect.top + rect.height / 2, { dir: 1 });
      card.classList.remove('is-in');
      card.classList.add('is-out');
      window.setTimeout(() => card.remove(), 220);
    };
    card.querySelector('.sk-flash-close').addEventListener('click', dismiss);
    if (ttl > 0) window.setTimeout(dismiss, ttl);
  };

  fx.notify = pushCard;

  // Observe legacy #toast so every app.js toast launches a Flash Stack card automatically
  const toastEl = document.getElementById('toast');
  if (toastEl) {
    let lastShownText = '';
    let lastShownAt = 0;
    const syncToast = () => {
      if (!toastEl.classList.contains('show')) return;
      const txt = toastEl.textContent?.trim();
      const now = Date.now();
      if (!txt || (txt === lastShownText && now - lastShownAt < 900)) return;
      lastShownText = txt;
      lastShownAt = now;
      pushCard(txt, { kind: 'action' });
    };
    const mo = new MutationObserver(syncToast);
    mo.observe(toastEl, { attributes: true, attributeFilter: ['class'], childList: true, characterData: true, subtree: true });
  }
}

/* ==========================================================================
   2. KATANA SELECT (upgrades every native <select> with slash VFX + 2-way sync)
   ========================================================================== */
const katanaRegistry = new Set();

function closeAllKatana(except = null) {
  for (const item of katanaRegistry) {
    if (item !== except) item.close();
  }
}

function upgradeKatanaSelect(selectEl) {
  if (!selectEl || selectEl.dataset.katanaUpgraded === '1') return;
  selectEl.dataset.katanaUpgraded = '1';

  const wrap = document.createElement('div');
  wrap.className = 'sk-katana-select';
  if (selectEl.id) wrap.dataset.for = selectEl.id;

  selectEl.parentNode.insertBefore(wrap, selectEl);
  wrap.appendChild(selectEl);
  selectEl.classList.add('sk-native-select-hidden');

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'sk-katana-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.innerHTML = `<span class="sk-katana-label"></span><span class="sk-katana-arrow" aria-hidden="true">▾</span>`;

  const menu = document.createElement('div');
  menu.className = 'sk-katana-menu';
  menu.setAttribute('role', 'listbox');
  menu.hidden = true;

  wrap.append(trigger, menu);
  const labelEl = trigger.querySelector('.sk-katana-label');

  const rebuildOptions = () => {
    const opts = [...selectEl.options];
    const selected = selectEl.selectedOptions[0] ?? opts[0];
    labelEl.textContent = selected ? selected.textContent : '请选择';
    menu.innerHTML = '';
    opts.forEach((opt, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.role = 'option';
      btn.className = `sk-katana-option${opt.value === selectEl.value ? ' is-selected' : ''}`;
      btn.style.setProperty('--sk-i', String(Math.min(idx, 10)));
      btn.textContent = opt.textContent;
      btn.disabled = opt.disabled;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectEl.value = opt.value;
        selectEl.dispatchEvent(new Event('input', { bubbles: true }));
        selectEl.dispatchEvent(new Event('change', { bubbles: true }));
        syncLabel();
        const r = trigger.getBoundingClientRect();
        fx.squash(trigger, { pop: 1.05, tilt: 1.5 });
        fx.kira(r.left + r.width / 2, r.top + r.height / 2, { count: 3, spread: 30, color: PALETTE.pink });
        api.close();
      });
      menu.appendChild(btn);
    });
  };

  const syncLabel = () => {
    const selected = selectEl.selectedOptions[0] ?? selectEl.options[0];
    labelEl.textContent = selected ? selected.textContent : '请选择';
    menu.querySelectorAll('.sk-katana-option').forEach((btn, i) => {
      const opt = selectEl.options[i];
      btn.classList.toggle('is-selected', Boolean(opt && opt.value === selectEl.value));
    });
    trigger.classList.toggle('is-pending', selectEl.classList.contains('is-pending'));
  };

  const api = {
    open() {
      closeAllKatana(api);
      rebuildOptions();
      menu.hidden = false;
      wrap.classList.add('is-open');
      trigger.setAttribute('aria-expanded', 'true');
      const r = trigger.getBoundingClientRect();
      fx.seamSlash(r.left, r.bottom + 1, r.width);
      fx.squash(trigger, { pop: 1.04, tilt: 1.2 });
    },
    close() {
      if (menu.hidden) return;
      menu.hidden = true;
      wrap.classList.remove('is-open');
      trigger.setAttribute('aria-expanded', 'false');
    },
  };

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) api.open();
    else api.close();
  });

  selectEl.addEventListener('change', syncLabel);
  const mo = new MutationObserver(() => {
    rebuildOptions();
    syncLabel();
  });
  mo.observe(selectEl, { childList: true, attributes: true, attributeFilter: ['class', 'disabled'] });

  // Also periodically catch programmatic `.value = ...` changes from app.js
  const valueDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (valueDesc?.set && valueDesc?.get) {
    Object.defineProperty(selectEl, 'value', {
      configurable: true,
      get() { return valueDesc.get.call(this); },
      set(v) {
        valueDesc.set.call(this, v);
        syncLabel();
      },
    });
  }

  rebuildOptions();
  katanaRegistry.add(api);
}

function initKatanaSelects() {
  document.querySelectorAll('select').forEach(upgradeKatanaSelect);
  document.addEventListener('click', () => closeAllKatana(null));
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeAllKatana(null);
  });
}

/* ==========================================================================
   3. LIQUID PULL-TO-REFRESH (wired to #recalculate)
   ========================================================================== */
function initLiquidPullRefresh() {
  const widget = document.getElementById('sakuga-pull-refresh');
  const recalcBtn = document.getElementById('recalculate');
  if (!widget || !recalcBtn) return;

  const blobPath = widget.querySelector('.sk-liquid-blob');
  const label = widget.querySelector('.sk-pull-label');
  const pct = widget.querySelector('.sk-pull-pct');

  let dragging = false;
  let startY = 0;
  let pull = 0;
  const THRESHOLD = 54;

  const setBlob = (ratio) => {
    const clamped = Math.max(0, Math.min(1.25, ratio));
    const stretch = clamped * 26;
    if (blobPath) {
      blobPath.setAttribute(
        'd',
        `M 10,8 Q 90,${8 + stretch * 1.45} 170,8 L 170,${28 + stretch * 0.4} Q 90,${32 + stretch * 1.65} 10,${28 + stretch * 0.4} Z`,
      );
    }
    if (pct) pct.textContent = `${Math.min(100, Math.round(clamped * 100))}%`;
    widget.classList.toggle('is-ready', clamped >= 1);
  };

  const fireRecalc = () => {
    const rect = widget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    widget.classList.add('is-snapping');
    if (label) label.textContent = '正在拉取最新数据并重算…';
    fx.liquidSplash(cx, cy);
    fx.burst(cx, cy, { scale: 0.95, spikes: 10 });
    fx.squash(widget, { pop: 1.06, tilt: 1.8 });
    recalcBtn.click();
    window.setTimeout(() => {
      widget.classList.remove('is-snapping', 'is-ready');
      setBlob(0);
      if (label) label.textContent = '下拉拉满或点击 · 重新计算阵容';
    }, 900);
  };

  widget.addEventListener('pointerdown', (e) => {
    dragging = true;
    startY = e.clientY;
    pull = 0;
    widget.setPointerCapture?.(e.pointerId);
    widget.classList.add('is-pulling');
  });

  widget.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    pull = Math.max(0, e.clientY - startY);
    const ratio = pull / THRESHOLD;
    setBlob(ratio);
    if (label) {
      label.textContent = ratio >= 1 ? '松手即刻弹射重算！' : '继续往下拉，像果冻一样拉满…';
    }
  });

  const endPull = () => {
    if (!dragging) return;
    dragging = false;
    widget.classList.remove('is-pulling');
    if (pull >= THRESHOLD || pull < 8) {
      // Either pulled past threshold OR simple tap/click -> trigger liquid snap + recalc!
      setBlob(1.05);
      fireRecalc();
    } else {
      setBlob(0);
      if (label) label.textContent = '下拉拉满或点击 · 重新计算阵容';
    }
    pull = 0;
  };

  widget.addEventListener('pointerup', endPull);
  widget.addEventListener('pointercancel', endPull);
  widget.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      fireRecalc();
    }
  });
}

/* ==========================================================================
   4. BENTO COMPOSER QUICK PRESET PILLS (synced 2-way with #model-mode)
   ========================================================================== */
function initBentoComposer() {
  const modeSelect = document.getElementById('model-mode');
  const pills = [...document.querySelectorAll('.bento-mode-pill[data-mode]')];
  if (!modeSelect || !pills.length) return;

  const syncPills = () => {
    pills.forEach((pill) => {
      pill.classList.toggle('is-active', pill.dataset.mode === modeSelect.value);
    });
  };

  pills.forEach((pill) => {
    pill.addEventListener('click', () => {
      modeSelect.value = pill.dataset.mode;
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      syncPills();
      const r = pill.getBoundingClientRect();
      fx.squash(pill, { pop: 1.07, tilt: 2 });
      fx.kira(r.left + r.width / 2, r.top + r.height / 2, { count: 4, spread: 34, color: PALETTE.pink });
    });
  });

  modeSelect.addEventListener('change', syncPills);
  syncPills();
}

/* ==========================================================================
   GLOBAL INTERACTIVE SAKUGA DELEGATION
   ========================================================================== */
const PRIMARY_BTN_SELECTOR = [
  '#submit-lineup',
  '#sync-week',
  '#recalculate',
  '#apply-model',
  '#copy-lineup-image',
  '#download-lineup-image',
  '#copy-top20-image',
  '#download-top20-image',
  '#copy-value-image',
  '#download-value-image',
  '#fantasy-generate',
  '#fantasy-account-load',
  '#confirm-submit-lineup',
].join(',');

const TAB_SELECTOR = '.app-tab, .date-tab, .lineup-view-tab, .icon-button, .sort-apply, .slate-dock-tab, .games-ctrl-btn';

function triggerImpactFrame(el) {
  if (REDUCED() || !el) return;
  el.classList.add('is-sakuga-inv');
  window.setTimeout(() => el.classList.remove('is-sakuga-inv'), 140);
}

document.addEventListener('click', (event) => {
  const target = event.target instanceof Element ? event.target : null;
  if (!target) return;

  const primaryBtn = target.closest(PRIMARY_BTN_SELECTOR);
  if (primaryBtn && !primaryBtn.disabled) {
    const rect = primaryBtn.getBoundingClientRect();
    const cx = event.clientX || (rect.left + rect.width / 2);
    const cy = event.clientY || (rect.top + rect.height / 2);
    triggerImpactFrame(primaryBtn);
    fx.squash(primaryBtn, { pop: 1.07, tilt: 2.2 });
    fx.burst(cx, cy, { scale: 0.92, spikes: 9 });
    fx.shards(cx, cy, { count: 7 });
    fx.kira(cx, cy, { count: 4, spread: 48, color: PALETTE.pink });
    return;
  }

  const tabBtn = target.closest(TAB_SELECTOR);
  if (tabBtn && !tabBtn.disabled) {
    const rect = tabBtn.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    fx.squash(tabBtn, { pop: 1.04, tilt: 1.4 });
    fx.puff(cx, rect.bottom - 2, { dir: Math.random() > 0.5 ? 1 : -1 });
    fx.kira(cx, cy, { count: 3, spread: 28, color: PALETTE.pink });
    return;
  }

  const playerRow = target.closest('.player-card, .is-clickable-player');
  if (playerRow) {
    const cx = event.clientX;
    const cy = event.clientY;
    if (cx && cy) fx.kira(cx, cy, { count: 3, spread: 24, color: PALETTE.lavender });
  }
}, { passive: true });

window.SakugaFX = fx;

const boot = () => {
  initFlashStack();
  initKatanaSelects();
  initLiquidPullRefresh();
  initBentoComposer();
};
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
