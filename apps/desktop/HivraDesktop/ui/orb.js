// A small dotted "thinking orb" (the website's activity indicator), drawn on
// a canvas: dots on a slowly turning sphere. Still when Reduce motion is on,
// pauses when the window is hidden, and caches the theme colour instead of
// calling getComputedStyle() on every animation frame.

const COS_TILT = Math.cos(0.4);
const SIN_TILT = Math.sin(0.4);
const TWO_PI = Math.PI * 2;

export function createOrb(canvas, size = 48) {
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = canvas.height = Math.round(size * ratio);
  canvas.style.width = canvas.style.height = `${size}px`;
  const context = canvas.getContext("2d");

  const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");

  let still = motionQuery.matches;
  let ink = "#222";
  const refreshInk = () => {
    ink = getComputedStyle(document.documentElement).getPropertyValue("--hg-fg").trim() || "#222";
  };
  refreshInk();

  const count = 90;
  const dots = new Array(count);
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < count; i++) {
    const y = 1 - (i / (count - 1)) * 2;
    const radius = Math.sqrt(1 - y * y);
    const theta = i * goldenAngle;
    dots[i] = [Math.cos(theta) * radius, y, Math.sin(theta) * radius];
  }

  let frame = 0;
  let running = false;

  const drawFrame = (time) => {
    context.clearRect(0, 0, canvas.width, canvas.height);
    const angle = still ? 0.6 : time / 1600;
    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const centre = canvas.width / 2;
    const scale = canvas.width * 0.42;
    context.fillStyle = ink;

    for (let i = 0; i < count; i++) {
      const [x, y, z] = dots[i];
      const rx = x * cosA + z * sinA;
      const rz = -x * sinA + z * cosA;
      const ty = y * COS_TILT - rz * SIN_TILT;
      const tz = y * SIN_TILT + rz * COS_TILT;
      const depth = (tz + 1) / 2;
      context.globalAlpha = 0.18 + depth * 0.72;
      context.beginPath();
      context.arc(centre + rx * scale, centre + ty * scale, (0.8 + depth * 1.3) * ratio, 0, TWO_PI);
      context.fill();
    }
  };

  const tick = (time) => {
    frame = 0;
    if (!running || document.hidden) return;
    drawFrame(time);
    if (!still) {
      frame = requestAnimationFrame(tick);
    }
  };

  const start = () => {
    if (running) return;
    running = true;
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
