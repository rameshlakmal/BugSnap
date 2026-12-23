// Small safelight touches across the page: slow red glows, like a darkroom lamp on graphite.
// Shaders (MIT, shaders.com), loaded from jsDelivr.
//
// Kept cheap on purpose:
// - Only on wide screens with WebGPU, and never with reduced motion or Data Saver. Everyone else
//   keeps the plain page and downloads nothing.
// - The library loads once, after the page has finished loading and the browser is idle.
// - A glow runs only while it is on screen (or about to be): it is destroyed when scrolled away
//   and when the tab is hidden, so at most one or two draw at a time.
(() => {
  const wide = matchMedia('(min-width: 961px)');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const lightScheme = matchMedia('(prefers-color-scheme: light)');
  const saveData = navigator.connection && navigator.connection.saveData;
  const canvases = [...document.querySelectorAll('canvas[data-fx]')];
  if (!canvases.length || !navigator.gpu || saveData) return;

  const theme = () => {
    const t = document.documentElement.dataset.theme;
    return t === 'light' || t === 'dark' ? t : lightScheme.matches ? 'light' : 'dark';
  };
  const stops = (list) => list.map((color, i) => ({ color, position: i / (list.length - 1) }));
  const mesh = (colors, more) => ({ type: 'MeshGradient', props: { stops: stops(colors), count: 5, smoothness: 3, swirl: 0.2, drift: 0.45, speed: 6, seed: 7, ...more } });
  // In dark mode a fine dither reads like film grain; in light mode it shows through text, so it is left out.
  const grain = (child, pixelSize = 2) => ({ type: 'Dither', props: { pattern: 'bayer4', pixelSize, colorMode: 'source' }, children: [child] });

  const EFFECTS = {
    // Behind the opening: the biggest and brightest one.
    hero: {
      dark: () => [grain(mesh(['#0f0f10', '#161415', '#2e1416', '#6a1c20']))],
      light: () => [mesh(['#fafafa', '#f7f1f1', '#f4dcdd', '#efbcbf'])],
    },
    // A lamp behind the two phone screenshots.
    phones: {
      dark: () => [mesh(['#0f0f10', '#1a1213', '#4a171a', '#7a2024'], { count: 4, seed: 3, speed: 5 })],
      light: () => [mesh(['#fafafa', '#f8eeee', '#f3d2d4', '#eeb3b6'], { count: 4, seed: 3, speed: 5 })],
    },
    // Behind the frosted privacy panel, so the glass has something to blur.
    privacy: {
      dark: () => [mesh(['#0f0f10', '#1a1314', '#45171a', '#7c2226'], { count: 4, seed: 11, speed: 4, swirl: -0.25 })],
      light: () => [mesh(['#fafafa', '#f7eeee', '#f2d0d2', '#ecb0b3'], { count: 4, seed: 11, speed: 4, swirl: -0.25 })],
    },
    // A low band under the last Download button.
    cta: {
      dark: () => [mesh(['#0f0f10', '#171314', '#3a1518', '#6a1c20'], { count: 4, seed: 21, speed: 5 })],
      light: () => [mesh(['#fafafa', '#f7efef', '#f3d6d8', '#efbcbf'], { count: 4, seed: 21, speed: 5 })],
    },
  };

  let lib = null;
  const load = () => (lib ||= import('https://cdn.jsdelivr.net/npm/shaders@5/dist/js/bundle.js'));
  const state = new Map(); // canvas -> { visible, shader, starting }

  async function start(canvas) {
    const s = state.get(canvas);
    if (s.shader || s.starting || document.hidden || !wide.matches || calm.matches) return;
    const fx = EFFECTS[canvas.dataset.fx];
    if (!fx) return;
    s.starting = true;
    try {
      const { createShader } = await load();
      if (!s.visible || document.hidden) return;
      s.shader = await createShader(canvas, { components: fx[theme()]() });
      if (!s.visible) return stop(canvas);
      canvas.classList.add('on');
    } catch (err) {
      console.warn('Shader skipped:', err?.message || err);
    } finally {
      s.starting = false;
    }
  }
  function stop(canvas) {
    const s = state.get(canvas);
    canvas.classList.remove('on');
    s.shader?.destroy?.();
    s.shader = null;
  }
  const refresh = () => canvases.forEach((c) => (state.get(c).visible && wide.matches && !calm.matches && !document.hidden ? start(c) : stop(c)));
  const restartAll = () => canvases.forEach((c) => { if (state.get(c).shader) { stop(c); start(c); } });

  function begin() {
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        state.get(e.target).visible = e.isIntersecting;
        e.isIntersecting ? start(e.target) : stop(e.target);
      }
    }, { rootMargin: '150px 0px' });
    canvases.forEach((c) => { state.set(c, { visible: false, shader: null, starting: false }); io.observe(c); });
    document.addEventListener('visibilitychange', refresh);
    wide.addEventListener('change', refresh);
    calm.addEventListener('change', refresh);
    lightScheme.addEventListener('change', restartAll);
    new MutationObserver(restartAll).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  // Wait for the page itself, then for an idle moment, so the glows never compete with first paint.
  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 600));
  const go = () => { if (wide.matches && !calm.matches) idle(begin); else { const later = () => { if (wide.matches && !calm.matches) { wide.removeEventListener('change', later); idle(begin); } }; wide.addEventListener('change', later); } };
  document.readyState === 'complete' ? go() : addEventListener('load', go, { once: true });
})();
