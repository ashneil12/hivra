const COS_TILT = Math.cos(0.4);
const SIN_TILT = Math.sin(0.4);
const TWO_PI = Math.PI * 2;
const DOT_COUNT = 90;
const ALPHA_BUCKETS = 8;
const MIN_FRAME_MS = 32;

const SPHERE_COORDS = new Float32Array(DOT_COUNT * 3);
{
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < DOT_COUNT; i++) {
    const y = 1 - (i / (DOT_COUNT - 1)) * 2;
    const radius = Math.sqrt(1 - y * y);
    const theta = i * goldenAngle;
    const base = i * 3;
    SPHERE_COORDS[base] = Math.cos(theta) * radius;
    SPHERE_COORDS[base + 1] = y;
    SPHERE_COORDS[base + 2] = Math.sin(theta) * radius;
  }
}

const BUCKET_ALPHAS = new Float32Array(ALPHA_BUCKETS);
for (let b = 0; b < ALPHA_BUCKETS; b++) {
  BUCKET_ALPHAS[b] = 0.18 + ((b + 0.5) / ALPHA_BUCKETS) * 0.72;
}

export function createOrb(canvas, size = 48) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = canvas.height = Math.round(size * ratio);
  canvas.style.width = canvas.style.height = `${size}px`;
  const context =
    canvas.getContext("2d", { alpha: true, desynchronized: true }) ||
    canvas.getContext("2d");

  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");

  let still = motionQuery.matches;
  let ink = "#222";
  const refreshInk = () => {
    ink = getComputedStyle(document.documentElement).getPropertyValue("--hg-fg").trim() || "#222";
  };
  refreshInk();

  // Per-frame scratch buffers: x, y, radius, bucket index for each dot.
  const projX = new Float32Array(DOT_COUNT);
  const projY = new Float32Array(DOT_COUNT);
  const projR = new Float32Array(DOT_COUNT);
  const projB = new Uint8Array(DOT_COUNT);
  const bucketCounts = new Uint8Array(ALPHA_BUCKETS);

  let frame = 0;
  let running = false;
  let lastDraw = 0;

  const drawFrame = (time) => {
    context.clearRect(0, 0, canvas.width, canvas.height);
    const angle = still ? 0.6 : time / 1600;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const centre = canvas.width * 0.5;
    const scale = canvas.width * 0.42;

    bucketCounts.fill(0);
    for (let i = 0; i < DOT_COUNT; i++) {
      const base = i * 3;
      const x = SPHERE_COORDS[base];
      const y = SPHERE_COORDS[base + 1];
      const z = SPHERE_COORDS[base + 2];
      const rx = x * cosA + z * sinA;
      const rz = -x * sinA + z * cosA;
      const ty = y * COS_TILT - rz * SIN_TILT;
      const tz = y * SIN_TILT + rz * COS_TILT;
      const depth = (tz + 1) * 0.5;
      let bucket = (depth * ALPHA_BUCKETS) | 0;
      if (bucket < 0) bucket = 0;
      else if (bucket >= ALPHA_BUCKETS) bucket = ALPHA_BUCKETS - 1;
      projX[i] = centre + rx * scale;
      projY[i] = centre + ty * scale;
      projR[i] = (0.8 + depth * 1.3) * ratio;
      projB[i] = bucket;
      bucketCounts[bucket]++;
    }

    context.fillStyle = ink;
    for (let b = 0; b < ALPHA_BUCKETS; b++) {
      if (bucketCounts[b] === 0) continue;
      context.globalAlpha = BUCKET_ALPHAS[b];
      context.beginPath();
      for (let i = 0; i < DOT_COUNT; i++) {
        if (projB[i] !== b) continue;
        const cx = projX[i];
        const cy = projY[i];
        const r = projR[i];
        context.moveTo(cx + r, cy);
        context.arc(cx, cy, r, 0, TWO_PI);
      }
      context.fill();
    }
    context.globalAlpha = 1;
  };

  const tick = (time) => {
    frame = 0;
    if (!running || document.hidden) return;
    if (still || lastDraw === 0 || time - lastDraw >= MIN_FRAME_MS) {
      lastDraw = time;
      drawFrame(time);
    }
    if (!still) {
      frame = requestAnimationFrame(tick);
    }
  };

  const start = () => {
    if (running) return;
    running = true;
    lastDraw = 0;
    refreshInk();
    if (!document.hidden) {
      frame = requestAnimationFrame(tick);
    }
  };

  const stop = () => {
    running = false;
    if (frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };

  const onVisibility = () => {
    if (!running) return;
    if (document.hidden) {
      if (frame) {
        cancelAnimationFrame(frame);
        frame = 0;
      }
    } else if (!frame) {
      lastDraw = 0;
      frame = requestAnimationFrame(tick);
    }
  };

  const onThemeChange = () => {
    refreshInk();
    if (running && still && !document.hidden) {
      drawFrame(0);
    }
  };

  const onMotionChange = (event) => {
    still = event.matches;
    if (running && !document.hidden && !frame) {
      lastDraw = 0;
      frame = requestAnimationFrame(tick);
    }
  };

  document.addEventListener("visibilitychange", onVisibility);
  themeQuery.addEventListener("change", onThemeChange);
  motionQuery.addEventListener("change", onMotionChange);

  const destroy = () => {
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
    themeQuery.removeEventListener("change", onThemeChange);
    motionQuery.removeEventListener("change", onMotionChange);
  };

  return { start, stop, destroy };
}

export function mountOrb(canvas, size = 48) {
  const orb = createOrb(canvas, size);
  orb.start();
  return orb.destroy;
}
