// Small safelight touches across the page: slow red glows, like a darkroom lamp on graphite.
//
// Two ways to draw, picked once per visit:
// - WebGPU (current desktop browsers, some phones): Shaders (MIT, shaders.com) from jsDelivr.
// - WebGL (almost every phone): a tiny built-in shader below that draws the same glows, at half
//   resolution and about 30 frames a second, so it stays light on battery.
//
// Kept cheap either way:
// - Nothing runs on phones and tablets (it made scrolling lag there), with reduced motion or with
//   Data Saver; those visitors keep the plain page and download nothing.
// - Drawing starts only after the page has loaded and the browser is idle.
// - A glow runs only while it is on screen (or about to be): it is stopped when scrolled away
//   and when the tab is hidden, so at most one or two draw at a time.
(() => {
  const small = matchMedia('(max-width: 960px)');
  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  const lightScheme = matchMedia('(prefers-color-scheme: light)');
  const saveData = navigator.connection && navigator.connection.saveData;
  const canvases = [...document.querySelectorAll('canvas[data-fx]')];
  if (!canvases.length || saveData) return;

  const theme = () => {
    const t = document.documentElement.dataset.theme;
    return t === 'light' || t === 'dark' ? t : lightScheme.matches ? 'light' : 'dark';
  };

  // Each glow: four colours from the page towards the safelight, a seed, motion and (dark only) grain.
  const GLOWS = {
    hero: { dark: ['#0f0f10', '#161415', '#2e1416', '#6a1c20'], light: ['#fafafa', '#f7f1f1', '#f4dcdd', '#efbcbf'], seed: 7, grain: 2 },
    phones: { dark: ['#0f0f10', '#1a1213', '#4a171a', '#7a2024'], light: ['#fafafa', '#f8eeee', '#f3d2d4', '#eeb3b6'], seed: 3, count: 4, speed: 5 },
    privacy: { dark: ['#0f0f10', '#1a1314', '#45171a', '#7c2226'], light: ['#fafafa', '#f7eeee', '#f2d0d2', '#ecb0b3'], seed: 11, count: 4, speed: 4, swirl: -0.25 },
    cta: { dark: ['#0f0f10', '#171314', '#3a1518', '#6a1c20'], light: ['#fafafa', '#f7efef', '#f3d6d8', '#efbcbf'], seed: 21, count: 4, speed: 5 },
  };

  // ---- WebGPU: Shaders ----
  const stops = (list) => list.map((color, i) => ({ color, position: i / (list.length - 1) }));
  function components(g, mode) {
    const mesh = { type: 'MeshGradient', props: { stops: stops(g[mode]), count: g.count || 5, smoothness: 3, swirl: g.swirl ?? 0.2, drift: 0.45, speed: g.speed || 6, seed: g.seed } };
    // In dark mode a fine dither reads like film grain; in light mode it shows through text.
    return mode === 'dark' && g.grain ? [{ type: 'Dither', props: { pattern: 'bayer4', pixelSize: g.grain, colorMode: 'source' }, children: [mesh] }] : [mesh];
  }
  let lib = null;
  const gpu = {
    async start(canvas, g, mode) {
      const { createShader } = await (lib ||= import('https://cdn.jsdelivr.net/npm/shaders@5/dist/js/bundle.js'));
      const shader = await createShader(canvas, { components: components(g, mode) });
      return () => shader?.destroy?.();
    },
  };

  // ---- WebGL: the built-in glow ----
  const VERT = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
  const FRAG = `precision mediump float;
uniform vec2 r;uniform float t,seed,grain;uniform vec3 c0,c1,c2,c3;
float blob(vec2 p,vec2 c,float s){vec2 d=p-c;return exp(-dot(d,d)/s);}
float bayer(vec2 f){vec2 q=mod(floor(f),4.);float x=q.x,y=q.y;
 return mod(x*8.+y*4.+mod(x+y,2.)*2.+mod(y,2.)*1.,16.)/16.;}
void main(){
 vec2 uv=gl_FragCoord.xy/r;vec2 p=uv;p.x*=r.x/r.y;float a=r.x/r.y;
 float s=seed;
 vec2 b1=vec2(a*(.72+.18*sin(t*.11+s)),.30+.16*cos(t*.09+s*1.7));
 vec2 b2=vec2(a*(.35+.20*cos(t*.07+s*2.3)),.55+.18*sin(t*.10+s));
 vec2 b3=vec2(a*(.55+.25*sin(t*.05+s*3.1)),.15+.12*cos(t*.12+s*.6));
 float v=(blob(p,b1,.12)+blob(p,b2,.09)*.7+blob(p,b3,.06)*.5)*.78;
 v=clamp(v,0.,1.);
 vec3 col=v<.35?mix(c0,c1,v/.35):v<.65?mix(c1,c2,(v-.35)/.3):mix(c2,c3,(v-.65)/.35);
 if(grain>0.){col+= (bayer(gl_FragCoord.xy/grain)-.5)/40.;}
 gl_FragColor=vec4(col,1.);}`;
  const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
  const gl1 = {
    start(canvas, g, mode) {
      const gl = canvas.getContext('webgl', { antialias: false, alpha: false, depth: false, powerPreference: 'low-power' });
      if (!gl) throw new Error('no WebGL');
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT)); gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error('shader did not build');
      gl.useProgram(prog);
      gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'p');
      gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      const u = (n) => gl.getUniformLocation(prog, n);
      g[mode].forEach((c, i) => gl.uniform3fv(u('c' + i), hex(c)));
      gl.uniform1f(u('seed'), g.seed);
      gl.uniform1f(u('grain'), mode === 'dark' && g.grain ? 1 : 0);
      // Half resolution: the glow is soft anyway, and it is a quarter of the pixels to draw.
      const size = () => {
        const w = Math.max(1, Math.round(canvas.clientWidth * 0.5)), h = Math.max(1, Math.round(canvas.clientHeight * 0.5));
        if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; gl.viewport(0, 0, w, h); gl.uniform2f(u('r'), w, h); }
      };
      const speed = (g.speed || 6) / 6, t0 = performance.now() - g.seed * 1000;
      let raf = 0, last = 0;
      const frame = (now) => {
        raf = requestAnimationFrame(frame);
        if (now - last < 33) return; // about 30 frames a second
        last = now; size();
        gl.uniform1f(u('t'), ((now - t0) / 1000) * speed);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      };
      raf = requestAnimationFrame(frame);
      return () => { cancelAnimationFrame(raf); gl.getExtension('WEBGL_lose_context')?.loseContext(); };
    },
  };

  // Pick the engine once. navigator.gpu alone is not enough: many phones have it but no adapter.
  let engine = null;
  async function pick() {
    try { if (navigator.gpu && (await navigator.gpu.requestAdapter())) return gpu; } catch {}
    try { if (document.createElement('canvas').getContext('webgl')) return gl1; } catch {}
    return null;
  }

  const state = new Map(); // canvas -> { visible, stop, starting }
  async function start(canvas) {
    const s = state.get(canvas);
    if (s.stop || s.starting || document.hidden || calm.matches || small.matches || !engine) return;
    const g = GLOWS[canvas.dataset.fx];
    if (!g) return;
    s.starting = true;
    try {
      const stopFn = await engine.start(canvas, g, theme());
      s.stop = stopFn;
      s.used = true;
      if (!s.visible || document.hidden) return stop(canvas);
      canvas.classList.add('on');
    } catch (err) {
      console.warn('Glow skipped:', err?.message || err);
    } finally {
      s.starting = false;
    }
  }
  function stop(canvas) {
    const s = state.get(canvas);
    canvas.classList.remove('on');
    s.stop?.();
    s.stop = null;
  }
  // A WebGL canvas cannot change context after one is lost, so a restart swaps in a fresh canvas.
  function fresh(canvas) {
    if (engine !== gl1) return canvas;
    const c = canvas.cloneNode(false);
    canvas.replaceWith(c);
    const s = state.get(canvas); state.delete(canvas); state.set(c, s);
    io.unobserve(canvas); io.observe(c);
    return c;
  }
  let io = null;
  const restartAll = () => [...state.keys()].forEach((c) => { if (state.get(c).stop) { stop(c); start(fresh(c)); } });
  const resume = () => [...state.keys()].forEach((c) => { const s = state.get(c); if (s.visible && !s.stop) start(s.used ? fresh(c) : c); });

  async function begin() {
    engine = await pick();
    if (!engine) return;
    io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const s = state.get(e.target);
        if (!s) continue;
        s.visible = e.isIntersecting;
        if (e.isIntersecting) start(s.used ? fresh(e.target) : e.target);
        else stop(e.target);
      }
    }, { rootMargin: '150px 0px' });
    canvases.forEach((c) => { state.set(c, { visible: false, stop: null, starting: false, used: false }); io.observe(c); });
    document.addEventListener('visibilitychange', () => (document.hidden ? [...state.keys()].forEach(stop) : resume()));
    small.addEventListener('change', () => (small.matches ? [...state.keys()].forEach(stop) : resume()));
    calm.addEventListener('change', () => (calm.matches ? [...state.keys()].forEach(stop) : resume()));
    lightScheme.addEventListener('change', restartAll);
    new MutationObserver(restartAll).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  // Wait for the page itself, then for an idle moment, so the glows never compete with first paint.
  const idle = (fn) => (window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 600));
  const go = () => {
    if (!small.matches) return idle(begin);
    const later = () => { if (!small.matches) { small.removeEventListener('change', later); idle(begin); } };
    small.addEventListener('change', later);
  };
  document.readyState === 'complete' ? go() : addEventListener('load', go, { once: true });
})();
