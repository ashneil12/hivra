/**
 * Embedded data manifest tool for no-fork upstream Hermes migrations.
 * Runs on the guest against the Docker state and workspace volumes:
 *   manifest <state_dir> <workspace_dir> <out.json> [user_modified_skills.json]
 *   compare  <before.json> <after.json> [allow_env_drop...]   (exit 1 on any difference)
 */
export const NOFORK_MANIFEST_PY = String.raw`#!/usr/bin/env python3
import hashlib, json, os, re, sqlite3, sys

SKIP_DIRS = {"cache", ".cache", "logs", "state", "hermes-agent", ".local", "uv", "yarn", "npm", "python",
             "lazy-packages", "backups", "bin", "installs", "plugin-update-checks", "sandboxes", "gh",
             ".config", "audio_cache", "image_cache", "pending_messages", "pipx", "go", "cargo", "rustup",
             "bun", "deno", "gem", "composer", "dotnet", "corepack", "pnpm", "runtime", "source-checks"}
NESTED_SKIP_DIRS = {"cache", ".cache", "logs", "runtime", "source-checks", "audio_cache", "image_cache"}
SKIP_FILES = {".clean_shutdown", "gateway.pid", "gateway.lock", "gateway_state.json", "gateway-starts.log", "auth.lock",
              "spawn-ledger.json", ".skills_prompt_snapshot.json", "channel_directory.json", "ticker_heartbeat",
              "ticker_last_success", "install_id", "models_dev_cache.json", "models_dev_cache.etag",
              "context_length_cache.yaml", "provider_models_cache.json", "ollama_cloud_models_cache.json",
              "mcp_schema_cache.json", ".install_method", "pip.conf"}
SKIP_SUFFIX = (".lock", "-wal", "-shm", ".pyc", ".log", ".tmp", ".etag")
DB_SUFFIX = (".db", ".sqlite", ".sqlite3")
FTS_SHADOW_SUFFIX = ("_fts_data", "_fts_idx", "_fts_docsize", "_fts_config", "_fts_content")
MAX_HASH = 20 * 1024 * 1024
MAX_IDS = 200000

def sha(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def walk(root, top_skip):
    out = {}
    if not os.path.isdir(root):
        return out
    for d, dirs, files in os.walk(root):
        rel_d = os.path.relpath(d, root)
        if rel_d == ".":
            dirs[:] = [x for x in dirs if x not in top_skip]
        elif top_skip:
            dirs[:] = [x for x in dirs if x not in NESTED_SKIP_DIRS]
        for f in files:
            p = os.path.join(d, f)
            rel = os.path.relpath(p, root)
            if os.path.islink(p) or not os.path.isfile(p):
                continue
            out[rel] = p
    return out

def normalize_for_json(node):
    if isinstance(node, dict):
        return {str(k): normalize_for_json(v) for k, v in node.items()}
    if isinstance(node, list):
        return [normalize_for_json(v) for v in node]
    return node

def leaves(text):
    try:
        import yaml
        data = yaml.safe_load(text)
    except Exception:
        return None
    if not isinstance(data, dict) or not data:
        return None
    flat = {}
    def walk_node(node, prefix):
        if isinstance(node, dict):
            for k, v in node.items():
                walk_node(v, prefix + "/" + str(k))
        else:
            flat[prefix] = json.dumps(normalize_for_json(node), sort_keys=True, default=str)
    try:
        walk_node(data, "")
    except Exception:
        return None
    return flat or None

YAML_KEY_LINE_RE = re.compile(r"^([a-z_][a-z0-9_]{0,31})\s*:(?:\s|$)")
SECRET_KEY_PREFIXES = ("ghp_", "gho_", "ghu_", "ghs_", "ghr_", "sk_", "pk_", "rk_", "xox")
TOOLSET_TOKEN_RE = re.compile(r"[A-Za-z0-9_.:-]{1,128}")

def is_valid_toolset_token(value):
    return isinstance(value, str) and bool(TOOLSET_TOKEN_RE.fullmatch(value))

def is_additive_toolset_list(key, before_raw, after_raw):
    """Allow upstream Hermes schema upgrades that append newly introduced built-in
    toolsets to /platform_toolsets/<platform>, /known_builtin_toolsets/<platform>,
    or top-level /known_builtin_toolsets while preserving 100% of previously
    configured non-empty toolset entries."""
    parts = key.split("/")
    valid_key = (
        (
            len(parts) == 3
            and parts[0] == ""
            and parts[1] in ("platform_toolsets", "known_builtin_toolsets")
            and is_valid_toolset_token(parts[2])
        )
        or (len(parts) == 2 and parts[0] == "" and parts[1] == "known_builtin_toolsets")
    )
    if not valid_key or after_raw is None:
        return False
    try:
        before_val = json.loads(before_raw)
        after_val = json.loads(after_raw)
    except Exception:
        return False
    if not (isinstance(before_val, list) and isinstance(after_val, list)):
        return False
    # Never silently expand an empty allowlist ([], e.g. user explicitly disabled
    # all toolsets on a platform) into arbitrary toolsets.
    if len(before_val) == 0:
        return False
    if not all(is_valid_toolset_token(item) for item in before_val):
        return False
    if not all(is_valid_toolset_token(item) for item in after_val):
        return False
    return set(before_val) <= set(after_val)

def db_summary(path):
    res = {}
    try:
        conn = sqlite3.connect("file:" + path + "?mode=ro", uri=True, timeout=10)
        tables = [r[0] for r in conn.execute("select name from sqlite_master where type='table' and name not like 'sqlite_%'")]
        for t in tables:
            if t.endswith(FTS_SHADOW_SUFFIX):
                continue
            try:
                n = conn.execute('select count(*) from "%s"' % t).fetchone()[0]
            except Exception:
                continue
            ids = None
            if n <= MAX_IDS:
                try:
                    ids = [r[0] for r in conn.execute('select rowid from "%s"' % t)]
                except Exception:
                    ids = None
            res[t] = {"n": n, "ids": ids}
        conn.close()
    except Exception as e:
        res["__error__"] = {"n": -1, "ids": None, "err": str(e)[:120]}
    return res

def bundled_managed(state, user_modified):
    """Bundled skills Hermes itself owns and refreshes on update (never ones the user edited)."""
    names = set()
    try:
        for line in open(os.path.join(state, "skills", ".bundled_manifest"), errors="replace").read().splitlines():
            if ":" in line:
                names.add(line.split(":", 1)[0].strip())
    except OSError:
        pass
    return sorted(names - set(user_modified))

def build(state, workspace, user_modified):
    out = {"files": {}, "dbs": {}, "workspace": {}, "env_keys": [], "auth_keys": [], "cron_jobs": [],
           "config_lines": [], "config_leaves": None, "bundled_managed": bundled_managed(state, user_modified)}
    for rel, p in sorted(walk(state, SKIP_DIRS).items()):
        base = os.path.basename(rel)
        if base in SKIP_FILES or base.endswith(SKIP_SUFFIX) or base.startswith("config.yaml.bak."):
            continue
        if rel == "cron/executions.db" or rel.endswith("/cron/executions.db"):
            continue
        if rel.startswith("cron/output/") or "/cron/output/" in rel:
            continue
        if base.endswith(DB_SUFFIX):
            out["dbs"][rel] = db_summary(p)
            continue
        if rel == ".env":
            for line in open(p, errors="replace").read().splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    out["env_keys"].append(line.split("=", 1)[0])
            continue
        if rel == "auth.json":
            try:
                auth_data = json.load(open(p, errors="replace"))
                if isinstance(auth_data, dict):
                    keys = sorted(str(k) for k in auth_data.keys())
                    providers = auth_data.get("providers")
                    if isinstance(providers, dict):
                        keys += sorted("providers." + str(k) for k in providers.keys())
                    out["auth_keys"].extend(keys or ["__present__"])
                else:
                    out["auth_keys"].append("__present__")
            except Exception:
                out["auth_keys"].append("__present__")
            continue
        if (rel.startswith("mcp-tokens/") or "/mcp-tokens/" in rel) and base.endswith(".json"):
            try:
                tok_data = json.load(open(p, errors="replace"))
                if isinstance(tok_data, dict) and tok_data:
                    out["auth_keys"].extend(sorted(rel + ":" + str(k) for k in tok_data.keys()))
                else:
                    out["auth_keys"].append(rel + ":__present__")
            except Exception:
                out["auth_keys"].append(rel + ":__present__")
            continue
        if rel == "cron/jobs.json" or rel.endswith("/cron/jobs.json"):
            try:
                cron_data = json.load(open(p, errors="replace"))
                jobs = cron_data.get("jobs") if isinstance(cron_data, dict) else cron_data
                if isinstance(jobs, list) and jobs:
                    ids = sorted(rel + ":" + str(j.get("id") or j.get("name") or i) for i, j in enumerate(jobs) if isinstance(j, dict))
                    out["cron_jobs"].extend(ids or [rel + ":__present__"])
                else:
                    out["cron_jobs"].append(rel + ":__present__")
            except Exception:
                out["cron_jobs"].append(rel + ":__present__")
            continue
        if rel == "config.yaml":
            text = open(p, errors="replace").read()
            out["config_lines"] = [l.rstrip() for l in text.splitlines() if l.strip() and not l.strip().startswith("#")]
            out["config_leaves"] = leaves(text)
            continue
        size = os.path.getsize(p)
        out["files"][rel] = [size, sha(p) if size <= MAX_HASH else None]
    for rel, p in sorted(walk(workspace, set()).items()):
        size = os.path.getsize(p)
        out["workspace"][rel] = [size, sha(p) if size <= MAX_HASH else None]
    return out

def redact_config_line(line):
    """Never echo raw YAML values, URLs, secret-shaped prefixes, or list items
    in fallback diffs. Only emit a short lowercase snake_case mapping key name
    followed by ': <redacted>'."""
    stripped = line.strip()
    m = YAML_KEY_LINE_RE.match(stripped)
    if m and not m.group(1).startswith(SECRET_KEY_PREFIXES):
        return m.group(1) + ": <redacted>"
    return "<redacted>"

def compare(before, after, allow_env_drop):
    # Emit catastrophic data-loss findings BEFORE file/config drift findings so
    # callers reading only the first line (e.g. 'head -1') can never mask DB,
    # auth, cron, env, or missing-file loss behind a config setting diff.
    bad = []
    for db, tables in before["dbs"].items():
        if db not in after["dbs"]:
            bad.append("missing database: " + db)
            continue
        for t, v in tables.items():
            a = after["dbs"][db].get(t)
            if t == "__error__":
                continue
            if a is None:
                bad.append("missing table: %s.%s" % (db, t))
                continue
            if a["n"] < v["n"]:
                bad.append("rows lost: %s.%s %d -> %d" % (db, t, v["n"], a["n"]))
            elif v["ids"] is not None and a["ids"] is not None and not set(v["ids"]) <= set(a["ids"]):
                bad.append("rows replaced: %s.%s" % (db, t))
    missing_keys = [k for k in before["env_keys"] if k not in after["env_keys"] and k not in allow_env_drop]
    for k in missing_keys:
        bad.append("env key gone: " + k)
    after_auth = set(after.get("auth_keys", []))
    for k in before.get("auth_keys", []):
        if k not in after_auth:
            bad.append("auth provider gone: " + k)
    after_cron = set(after.get("cron_jobs", []))
    for k in before.get("cron_jobs", []):
        if k not in after_cron:
            bad.append("cron job gone: " + k)
    managed = set(before.get("bundled_managed", []))
    changed_files = []
    for rel, v in before["files"].items():
        parts = rel.split("/")
        if parts[0] == "skills" and (parts[-1] == ".bundled_manifest" or managed & set(parts[1:])):
            continue  # a bundled skill Hermes refreshes itself; the ones the user edited are not in this set
        a = after["files"].get(rel)
        if a is None:
            bad.append("missing file: " + rel)
        elif a != v:
            changed_files.append("changed file: " + rel)
    for rel, v in before["workspace"].items():
        a = after["workspace"].get(rel)
        if a is None:
            bad.append("missing workspace file: " + rel)
        elif a != v:
            changed_files.append("changed workspace file: " + rel)
    bad.extend(changed_files)
    SKIP_CONFIG_KEYS = {"/_config_version", "/terminal/docker_image"}
    if before.get("config_leaves") is not None and after.get("config_leaves") is not None:
        missing_config_keys = []
        changed_config_keys = []
        for key, val in before["config_leaves"].items():
            if key in SKIP_CONFIG_KEYS:
                continue
            after_val = after["config_leaves"].get(key)
            if after_val is None:
                missing_config_keys.append("config setting gone: " + key)
            elif after_val != val:
                if is_additive_toolset_list(key, val, after_val):
                    continue
                changed_config_keys.append("config setting changed: " + key)
        bad.extend(missing_config_keys)
        bad.extend(changed_config_keys)
    else:
        if before.get("config_leaves") is not None and after.get("config_leaves") is None:
            bad.append("config invalid: config.yaml")
        kept = set(after["config_lines"])
        for line in before["config_lines"]:
            if line not in kept:
                bad.append("config line gone: " + redact_config_line(line))
    return bad

if __name__ == "__main__":
    mode = sys.argv[1]
    if mode == "manifest":
        modified = json.load(open(sys.argv[5])) if len(sys.argv) > 5 else []
        data = build(sys.argv[2], sys.argv[3], modified)
        json.dump(data, open(sys.argv[4], "w"))
        print("files=%d workspace=%d dbs=%d env_keys=%d" % (len(data["files"]), len(data["workspace"]), len(data["dbs"]), len(data["env_keys"])))
    elif mode == "compare":
        bad = compare(json.load(open(sys.argv[2])), json.load(open(sys.argv[3])), set(sys.argv[4:]))
        for b in bad:
            print(b)
        sys.exit(1 if bad else 0)
`;
