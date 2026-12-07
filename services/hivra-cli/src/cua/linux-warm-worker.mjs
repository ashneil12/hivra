import { spawn } from "node:child_process";

const WARM_IDLE_TTL_MS = 120_000;
const WARM_MAX_BUF_CHARS = 24 * 1024 * 1024;

export function buildLinuxWarmWorkerScript() {
  return "\nimport base64, hashlib, io, json, sys\n\nHAS_ATSPI = False\ntry:\n    import pyatspi\n    HAS_ATSPI = True\nexcept Exception:\n    pyatspi = None\n\nHAS_PIL = False\ntry:\n    from PIL import Image\n    HAS_PIL = True\nexcept Exception:\n    Image = None\n\ndef find_app(target_pid):\n    desktop = pyatspi.Registry.getDesktop(0)\n    for idx, app in enumerate(desktop):\n        try:\n            if app.get_process_id() == target_pid:\n                return idx, app\n        except Exception:\n            pass\n    return -1, None\n\ndef walk_tree(target_pid):\n    if not HAS_ATSPI:\n        return {\"ok\": False, \"error\": \"pyatspi_unavailable\"}\n    idx, app = find_app(target_pid)\n    if app is None:\n        return {\"ok\": True, \"nodes\": []}\n    nodes = []\n    def walk(acc, depth, path):\n        if depth > 18 or len(nodes) >= 1500:\n            return\n        try:\n            role = acc.getRoleName()\n            name = acc.name or \"\"\n            comp = acc.queryComponent()\n            ext = comp.getExtents(pyatspi.DESKTOP_COORDS)\n            states = acc.getState()\n            acts = []\n            try:\n                ai = acc.queryAction()\n                acts = [ai.getName(i) for i in range(ai.nActions)]\n            except Exception:\n                pass\n            val = None\n            try:\n                ti = acc.queryText()\n                val = ti.getText(0, min(ti.characterCount, 120))\n            except Exception:\n                pass\n            nodes.append({\n                \"role\": role, \"title\": name, \"value\": val,\n                \"enabled\": states.contains(pyatspi.STATE_ENABLED),\n                \"focused\": states.contains(pyatspi.STATE_FOCUSED),\n                \"actions\": acts, \"depth\": depth,\n                \"nativeId\": \".\".join(str(x) for x in path),\n                \"frame\": {\"x\": ext.x, \"y\": ext.y, \"width\": ext.width, \"height\": ext.height}\n            })\n        except Exception:\n            pass\n        try:\n            cnt = acc.childCount\n        except Exception:\n            cnt = 0\n        for i in range(cnt):\n            if len(nodes) >= 1500:\n                break\n            try:\n                walk(acc.getChildAtIndex(i), depth + 1, path + [i])\n            except Exception:\n                pass\n    walk(app, 0, [idx])\n    return {\"ok\": True, \"nodes\": nodes}\n\ndef resolve_node(target_pid, native_id):\n    if not HAS_ATSPI:\n        return None\n    parts = [int(x) for x in str(native_id or \"\").split(\".\") if x.isdigit()]\n    if not parts:\n        return None\n    _, app = find_app(target_pid)\n    if app is None:\n        return None\n    cur = app\n    for child_idx in parts[1:]:\n        cur = cur.getChildAtIndex(child_idx)\n    return cur\n\ndef resize_image(b64_data, max_w, max_h, use_png):\n    raw = base64.b64decode(b64_data)\n    if not HAS_PIL:\n        return {\"ok\": False, \"error\": \"pil_unavailable\"}\n    im = Image.open(io.BytesIO(raw))\n    w, h = im.size\n    if max_w > 0 and w > max_w:\n        h = max(1, round(h * max_w / w))\n        w = max_w\n    if max_h > 0 and h > max_h:\n        w = max(1, round(w * max_h / h))\n        h = max_h\n    if (w, h) != im.size:\n        im = im.resize((w, h), Image.Resampling.LANCZOS)\n    tiny = im.convert(\"L\").resize((8, 8), Image.Resampling.BILINEAR)\n    px = list(tiny.getdata())\n    avg = sum(px) / max(1, len(px))\n    bits = \"\".join(\"1\" if p >= avg else \"0\" for p in px)\n    fhash = \"%016x\" % int(bits, 2)\n    buf = io.BytesIO()\n    if use_png:\n        im.save(buf, format=\"PNG\")\n    else:\n        if im.mode not in (\"RGB\", \"L\"):\n            im = im.convert(\"RGB\")\n        im.save(buf, format=\"JPEG\", quality=72, optimize=True)\n    return {\"ok\": True, \"w\": w, \"h\": h, \"b64\": base64.b64encode(buf.getvalue()).decode(\"ascii\"), \"frameHash\": fhash}\n\nsys.stdout.write(json.dumps({\"ready\": True, \"hasAtspi\": HAS_ATSPI, \"hasPil\": HAS_PIL}) + \"\\n\")\nsys.stdout.flush()\n\nfor line in sys.stdin:\n    trimmed = line.strip()\n    if not trimmed:\n        continue\n    req_id = 0\n    try:\n        req = json.loads(trimmed)\n        req_id = int(req.get(\"id\", 0))\n        op = str(req.get(\"op\", \"\"))\n        if op == \"ping\":\n            res = {\"ok\": True, \"hasAtspi\": HAS_ATSPI, \"hasPil\": HAS_PIL}\n        elif op == \"walk\":\n            res = walk_tree(int(req.get(\"pid\", 0)))\n        elif op == \"action\":\n            cur = resolve_node(int(req.get(\"pid\", 0)), req.get(\"nativeId\", \"\"))\n            if cur is None:\n                res = {\"ok\": False, \"error\": \"node_not_found\"}\n            else:\n                ai = cur.queryAction()\n                res = {\"ok\": bool(ai.nActions > 0 and ai.doAction(0))}\n        elif op == \"set_text\":\n            cur = resolve_node(int(req.get(\"pid\", 0)), req.get(\"nativeId\", \"\"))\n            if cur is None:\n                res = {\"ok\": False, \"error\": \"node_not_found\"}\n            else:\n                et = cur.queryEditableText()\n                val = str(req.get(\"text\", \"\"))\n                if req.get(\"clearFirst\"):\n                    et.setTextContents(val)\n                else:\n                    ti = cur.queryText()\n                    pos = max(0, ti.characterCount)\n                    et.insertText(pos, val, len(val))\n                res = {\"ok\": True}\n        elif op == \"resize\":\n            res = resize_image(req.get(\"b64\", \"\"), int(req.get(\"maxW\", 0)), int(req.get(\"maxH\", 0)), bool(req.get(\"usePng\")))\n        else:\n            res = {\"ok\": False, \"error\": \"unknown_op\"}\n        sys.stdout.write(json.dumps({\"id\": req_id, \"ok\": True, \"result\": res}) + \"\\n\")\n        sys.stdout.flush()\n    except Exception as exc:\n        msg = \" \".join(str(exc).splitlines()).strip() or \"Linux warm worker error\"\n        sys.stdout.write(json.dumps({\"id\": req_id, \"ok\": False, \"error\": msg}) + \"\\n\")\n        sys.stdout.flush()\n";
}

export function parseLinuxWarmWorkerLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || !trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed.ready === true) {
      return { ready: true, hasAtspi: Boolean(parsed.hasAtspi), hasPil: Boolean(parsed.hasPil) };
    }
    const id = typeof parsed.id === "number" && Number.isFinite(parsed.id) ? parsed.id : NaN;
    if (Number.isNaN(id)) return null;
    if (parsed.ok === true) {
      return { id, ok: true, result: parsed.result && typeof parsed.result === "object" ? parsed.result : {} };
    }
    return {
      id,
      ok: false,
      error: typeof parsed.error === "string" && parsed.error.trim() ? parsed.error.trim() : "Linux warm worker error",
    };
  } catch {
    return null;
  }
}

export class PersistentLinuxPythonTransport {
  constructor(env = process.env) {
    this.env = env;
    this.child = null;
    this.readyPromise = null;
    this.queue = Promise.resolve();
    this.idleTimer = null;
    this.nextId = 1;
    this.buf = "";
    this.activePending = null;
  }

  clearIdle() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
  }

  armIdle() {
    this.clearIdle();
    this.idleTimer = setTimeout(() => this.stop(), WARM_IDLE_TTL_MS);
    this.idleTimer.unref();
  }

  ensureStarted(timeoutMs) {
    if (this.child && !this.child.killed && this.child.exitCode === null && this.readyPromise) {
      return this.readyPromise;
    }
    this.stop();
    const child = spawn("python3", ["-u", "-c", buildLinuxWarmWorkerScript()], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...this.env },
    });
    this.child = child;
    this.buf = "";
    child.stdin.on("error", () => {});

    let resolveReady;
    let rejectReady;
    let settledReady = false;
    this.readyPromise = new Promise((res, rej) => { resolveReady = res; rejectReady = rej; });

    const startupTimer = setTimeout(() => {
      if (!settledReady) {
        settledReady = true;
        this.stop();
        rejectReady(new Error("Timed out starting Linux warm python worker."));
      }
    }, Math.max(timeoutMs, 8_000));
    startupTimer.unref();

    const failAll = (err) => {
      clearTimeout(startupTimer);
      if (!settledReady) { settledReady = true; rejectReady(err); }
      if (this.activePending) {
        const p = this.activePending;
        this.activePending = null;
        clearTimeout(p.timer);
        p.reject(err);
      }
      this.child = null;
      this.readyPromise = null;
      this.clearIdle();
    };

    child.stdout.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      if (this.buf.length > WARM_MAX_BUF_CHARS) {
        failAll(new Error("Linux warm worker stdout exceeded buffer limit."));
        try { child.kill(); } catch {}
        return;
      }
      let nl = -1;
      while ((nl = this.buf.indexOf("\n")) !== -1) {
        const line = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        const parsed = parseLinuxWarmWorkerLine(line);
        if (!parsed) continue;
        if ("ready" in parsed) {
          if (!settledReady) { settledReady = true; clearTimeout(startupTimer); resolveReady(); }
          continue;
        }
        if (this.activePending && this.activePending.id === parsed.id) {
          const p = this.activePending;
          this.activePending = null;
          clearTimeout(p.timer);
          if (parsed.ok) p.resolve(parsed.result);
          else p.reject(new Error(parsed.error));
        }
      }
    });

    child.on("error", (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    child.on("exit", (code) => failAll(new Error(`Linux warm worker exited (code ${code ?? "null"})`)));
    return this.readyPromise;
  }

  async call(payload, timeoutMs = 10_000) {
    const task = this.queue.then(async () => {
      this.clearIdle();
      await this.ensureStarted(timeoutMs);
      const child = this.child;
      if (!child || child.killed || child.exitCode !== null) {
        throw new Error("Linux warm worker is not running.");
      }
      const id = this.nextId++;
      const line = JSON.stringify({ ...payload, id }) + "\n";
      try {
        return await new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            if (this.activePending?.id === id) {
              this.activePending = null;
              this.stop();
              reject(new Error(`Linux warm worker op "${String(payload.op)}" timed out after ${timeoutMs}ms.`));
            }
          }, timeoutMs);
          timer.unref();
          this.activePending = { id, resolve, reject, timer };
          child.stdin.write(line, "utf8");
        });
      } finally {
        if (this.child && !this.child.killed && this.child.exitCode === null) this.armIdle();
      }
    });
    this.queue = task.catch(() => {});
    return await task;
  }

  stop() {
    this.clearIdle();
    if (this.activePending) {
      const p = this.activePending;
      this.activePending = null;
      clearTimeout(p.timer);
      p.reject(new Error("Linux warm worker stopped."));
    }
    const child = this.child;
    this.child = null;
    this.readyPromise = null;
    this.buf = "";
    if (child && !child.killed && child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  }
}
