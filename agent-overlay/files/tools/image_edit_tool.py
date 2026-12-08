#!/usr/bin/env python3
"""Image editing tools (Venice-backed).

Four agent-facing tools wrap Venice's image-editing endpoints:

    image_upscale            POST /image/upscale
    image_edit               POST /image/edit             (inpaint / restyle)
    image_compose            POST /image/multi-edit       (1-3 layered images)
    image_remove_background  POST /image/background-remove

Authentication: ``VENICE_API_KEY`` (same key as Venice chat / image gen /
video gen / TTS / STT). Base URL is overridable via ``VENICE_BASE_URL``
so the same code targets either Venice direct or the HermesOS
managed-Venice proxy.

All four return the standard
``{success, image, model, provider, ...}`` envelope shared with
``image_generate`` so display/markdown rendering is uniform across the
toolset.
"""

from __future__ import annotations

import base64
import datetime
import json
import logging
import os
import urllib.parse
import uuid
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from tools.registry import registry
from tools.venice_extras_tool import fetch_url_bytes

logger = logging.getLogger(__name__)


DEFAULT_VENICE_BASE_URL = "https://api.venice.ai/api/v1"

# Venice's own /image/edit default is ``firered-image-edit`` - a weak editor
# that frequently drifts from the source (the "it edited it into a different
# image" failure). The modern multimodal editors (seedream / nano-banana /
# qwen / gpt-image) preserve composition far better. We default edits to the
# SAME family the user picked for *generation* (e.g. nano-banana-2 ->
# nano-banana-2-edit) so an edit looks like the image it came from, and fall
# back to a strong general editor when there's no usable mapping.
STRONG_DEFAULT_EDIT_MODEL = "seedream-v4-edit"
# Back-compat alias (older tests / callers referenced DEFAULT_EDIT_MODEL).
DEFAULT_EDIT_MODEL = STRONG_DEFAULT_EDIT_MODEL

# Known Venice /image/edit model ids (2026-05). Used to validate a derived
# "<gen-model>-edit" variant before we send it.
_EDIT_MODELS = {
    "firered-image-edit", "qwen-edit", "grok-imagine-edit",
    "grok-imagine-quality-edit", "qwen-image-2-edit", "qwen-image-2-pro-edit",
    "wan-2-7-pro-edit", "flux-2-max-edit", "gpt-image-2-edit",
    "gpt-image-1-5-edit", "nano-banana-2-edit", "nano-banana-pro-edit",
    "seedream-v5-lite-edit", "seedream-v4-edit",
}

# Generation model -> edit model where the name doesn't simply take a "-edit"
# suffix.
_GEN_TO_EDIT_SPECIAL = {
    "grok-imagine-image": "grok-imagine-edit",
    "wan-2-7-text-to-image": "wan-2-7-pro-edit",
    "flux-2-pro": "flux-2-max-edit",
}


def _read_configured_image_model() -> str:
    """Best-effort read of the user's configured Venice image-generation model.

    Order mirrors the venice image_gen plugin: ``VENICE_IMAGE_MODEL`` env →
    ``image_gen.venice.model`` → ``image_gen.model``.
    """
    env = os.environ.get("VENICE_IMAGE_MODEL", "").strip()
    if env:
        return env
    try:
        from hermes_cli.config import load_config

        cfg = load_config()
        ig = cfg.get("image_gen") if isinstance(cfg, dict) else None
        if isinstance(ig, dict):
            ven = ig.get("venice")
            if isinstance(ven, dict) and isinstance(ven.get("model"), str) and ven["model"].strip():
                return ven["model"].strip()
            if isinstance(ig.get("model"), str) and ig["model"].strip():
                return ig["model"].strip()
    except Exception:
        pass
    return ""


def _resolve_edit_model(call_override: Optional[str]) -> str:
    """Choose the edit model.

    Precedence: explicit ``model=`` arg > the configured generation model's
    edit variant (so edits match what the user generates with) > a strong
    general default. Never silently falls back to the weak firered default.
    """
    cand = (call_override or "").strip()
    if cand:
        return cand
    gen = _read_configured_image_model()
    if gen:
        if gen in _EDIT_MODELS or gen.endswith("-edit"):
            return gen
        suffixed = f"{gen}-edit"
        if suffixed in _EDIT_MODELS:
            return suffixed
        special = _GEN_TO_EDIT_SPECIAL.get(gen)
        if special:
            return special
    return STRONG_DEFAULT_EDIT_MODEL


def _resolve_credentials() -> Tuple[str, str]:
    """Return ``(api_key, base_url)``. api_key is "" when not configured."""
    api_key = os.environ.get("VENICE_API_KEY", "").strip()
    base_url = (
        os.environ.get("VENICE_BASE_URL", "").strip()
        or DEFAULT_VENICE_BASE_URL
    ).rstrip("/")
    return api_key, base_url


def _images_cache_dir() -> Path:
    """Return ``$HERMES_HOME/cache/images/``, creating parents as needed."""
    from hermes_constants import get_hermes_home

    path = get_hermes_home() / "cache" / "images"
    path.mkdir(parents=True, exist_ok=True)
    return path


def _save_binary_image(data: bytes, *, prefix: str, extension: str = "png") -> Path:
    safe_prefix = "".join(c if c.isalnum() or c in "-_" else "_" for c in str(prefix))[:80] or "image"
    safe_ext = "".join(c for c in str(extension) if c.isalnum())[:10] or "png"
    ts = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    short = uuid.uuid4().hex[:8]
    path = _images_cache_dir() / f"{safe_prefix}_{ts}_{short}.{safe_ext}"
    path.write_bytes(data)
    return path


def _content_type_extension(content_type: str) -> str:
    ct = (content_type or "").lower()
    if "png" in ct:
        return "png"
    if "webp" in ct:
        return "webp"
    if "jpeg" in ct or "jpg" in ct:
        return "jpg"
    return "png"


def _is_http_url(value: str) -> bool:
    v = value.strip().lower()
    return v.startswith("http://") or v.startswith("https://")


def _is_data_url(value: str) -> bool:
    return value.strip().lower().startswith("data:")


_IMAGE_MAGIC_PREFIXES = (
    b"\x89PNG\r\n\x1a\n",
    b"\xff\xd8\xff",
    b"GIF87a",
    b"GIF89a",
    b"BM",
)


def _looks_like_image_bytes(data: bytes) -> bool:
    if len(data) < 8:
        return False
    if any(data.startswith(sig) for sig in _IMAGE_MAGIC_PREFIXES):
        return True
    if data[:4] == b"RIFF" and len(data) >= 12 and data[8:12] == b"WEBP":
        return True
    return False


def _decode_data_url_or_base64(value: str, *, require_image_magic: bool = False) -> Optional[bytes]:
    if _is_data_url(value):
        comma = value.find(",")
        if comma < 0:
            return None
        payload = "".join(value[comma + 1 :].split())
    else:
        payload = "".join(value.split())
    if not payload:
        return None
    try:
        decoded = base64.b64decode(payload, validate=True)
    except Exception:
        return None
    if require_image_magic and not _looks_like_image_bytes(decoded):
        return None
    return decoded


def _open_image_for_upload(image: str) -> Tuple[bytes, str]:
    if not isinstance(image, str) or not image.strip():
        raise ValueError("image must be a non-empty string")
    candidate = image.strip()
    if _is_http_url(candidate):
        body, _ctype = fetch_url_bytes(candidate, timeout=60)
        url_name = Path(urllib.parse.urlsplit(candidate).path).name
        return body, url_name or "image.png"

    if _is_data_url(candidate):
        data = _decode_data_url_or_base64(candidate)
        if data is None:
            raise ValueError("Could not decode data: URL")
        return data, "image.png"

    path = Path(os.path.expanduser(candidate))
    if path.exists() and path.is_file():
        from tools.venice_extras_tool import _MAX_FETCH_BYTES
        size = path.stat().st_size
        if size > _MAX_FETCH_BYTES:
            raise ValueError(f"source image is larger than {_MAX_FETCH_BYTES // (1024 * 1024)} MB")
        return path.read_bytes(), path.name

    # Fall back to raw base64 only when strictly valid base64 decoding to an image.
    data = _decode_data_url_or_base64(candidate, require_image_magic=True)
    if data is None:
        raise FileNotFoundError(
            "Could not resolve image input: not a file path, URL, or base64 string"
        )
    return data, "image.png"


def _post_multipart(
    endpoint_path: str,
    *,
    image_bytes: bytes,
    image_name: str,
    data_fields: Dict[str, str],
    api_key: str,
    base_url: str,
    timeout: int = 180,
):
    """POST ``image_bytes`` + form fields to Venice. Returns the requests.Response."""
    import requests

    return requests.post(
        f"{base_url}{endpoint_path}",
        headers={
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "hermes-agent/image-edit-venice",
        },
        files={"image": (image_name, image_bytes)},
        data=data_fields,
        timeout=timeout,
        allow_redirects=False,
    )


# ---------------------------------------------------------------------------
# Managed-proxy upload sizing
#
# The HermesOS managed-Venice proxy runs on Vercel, whose Serverless Functions
# hard-cap the *request body* at 4.5 MB and reject anything larger at the
# platform layer (HTTP 413 "FUNCTION_PAYLOAD_TOO_LARGE") before our handler ever
# runs. Image *generate* sends a tiny JSON prompt, but image *edit/upscale/
# compose/background-remove* upload a full source image - a real photo easily
# clears 4.5 MB. Venice direct (api.venice.ai) has no such limit, which is why
# the identical call works against a direct key but 413s through the proxy.
#
# So before a managed upload we recompress/downscale the source to fit under the
# cap (leaving headroom for multipart boundaries + form fields). Quality drops
# slightly on huge inputs, but the alternative is a hard failure.
# ---------------------------------------------------------------------------
MANAGED_UPLOAD_LIMIT_BYTES = 4_000_000  # ~4 MB; safely under Vercel's 4.5 MB body cap


def _is_managed_proxy(base_url: str) -> bool:
    """True when *base_url* targets a HermesOS-managed proxy (not Venice direct)."""
    return "api.venice.ai" not in (base_url or "").lower()


def _shrink_image_bytes(image_bytes: bytes, target_bytes: int) -> bytes:
    """Best-effort downscale/recompress so ``len(result) <= target_bytes``.

    Returns the original bytes unchanged when already small enough, when Pillow
    is unavailable, or when the image can't be opened. Photos are re-encoded as
    JPEG (much smaller); images with transparency stay PNG and shrink by
    dimension only.
    """
    if len(image_bytes) <= target_bytes:
        return image_bytes
    try:
        from PIL import Image
        import io as _io
    except ImportError:
        logger.info(
            "Pillow unavailable - cannot shrink %d-byte image for managed upload",
            len(image_bytes),
        )
        return image_bytes
    try:
        img = Image.open(_io.BytesIO(image_bytes))
        img.load()
    except Exception as exc:
        logger.info("Could not open image for managed-upload shrink: %s", exc)
        return image_bytes

    has_alpha = img.mode in {"RGBA", "LA", "PA"} or (
        img.mode == "P" and "transparency" in img.info
    )
    if has_alpha:
        pil_format, quality_steps = "PNG", (None,)
        if img.mode != "RGBA":
            img = img.convert("RGBA")
    else:
        pil_format, quality_steps = "JPEG", (85, 70, 55, 40)
        if img.mode != "RGB":
            img = img.convert("RGB")

    best = image_bytes
    for attempt in range(6):
        if attempt == 0:
            work = img
        else:
            scale = 0.8 ** attempt
            new_w = max(int(img.width * scale), 64)
            new_h = max(int(img.height * scale), 64)
            work = img.resize((new_w, new_h))
        for q in quality_steps:
            buf = _io.BytesIO()
            save_kw: Dict[str, Any] = {"format": pil_format, "optimize": True}
            if q is not None:
                save_kw["quality"] = q
            try:
                work.save(buf, **save_kw)
            except Exception:
                continue
            data = buf.getvalue()
            if len(data) <= target_bytes:
                logger.info(
                    "Shrank image %d->%d bytes for managed upload (%s q=%s %dx%d)",
                    len(image_bytes), len(data), pil_format, q, work.width, work.height,
                )
                return data
            if len(data) < len(best):
                best = data
    logger.info(
        "Could not shrink image under %d bytes (best %d) for managed upload",
        target_bytes, len(best),
    )
    return best


def _prepare_upload_bytes(
    image_bytes: bytes,
    image_name: str,
    base_url: str,
    *,
    budget: int = MANAGED_UPLOAD_LIMIT_BYTES,
) -> Tuple[bytes, str]:
    """Shrink oversized images before a managed-proxy multipart upload.

    No-op for Venice-direct (no body cap) or already-small images. When a JPEG
    re-encode happens, the filename extension is corrected so Venice infers the
    right type.
    """
    if not _is_managed_proxy(base_url):
        return image_bytes, image_name
    shrunk = _shrink_image_bytes(image_bytes, budget)
    if len(shrunk) == len(image_bytes):
        return image_bytes, image_name
    name = image_name
    stem = Path(image_name).stem or "image"
    if shrunk[:3] == b"\xff\xd8\xff":
        name = f"{stem}.jpg"
    elif shrunk[:8] == b"\x89PNG\r\n\x1a\n":
        name = f"{stem}.png"
    return shrunk, name


def _is_payload_too_large(response) -> bool:
    """Detect Vercel's platform-level 413 (request body over the proxy cap)."""
    if getattr(response, "status_code", None) == 413:
        return True
    try:
        return "FUNCTION_PAYLOAD_TOO_LARGE" in (response.text or "")
    except Exception:
        return False


_TOO_LARGE_MESSAGE = (
    "Image is too large to upload through managed Venice (4.5 MB request limit). "
    "Try a smaller source image, or switch to a direct Venice API key."
)


def _success(image_path: str, *, tool: str, model: str = "", extra: Optional[Dict[str, Any]] = None) -> str:
    payload: Dict[str, Any] = {
        "success": True,
        "image": image_path,
        "tool": tool,
        "provider": "venice",
        "model": model,
    }
    if extra:
        for k, v in extra.items():
            payload.setdefault(k, v)
    return json.dumps(payload, ensure_ascii=False)


def _error(message: str, *, tool: str, error_type: str = "provider_error") -> str:
    return json.dumps(
        {
            "success": False,
            "image": None,
            "tool": tool,
            "provider": "venice",
            "error": message,
            "error_type": error_type,
        },
        ensure_ascii=False,
    )


def _decode_error_message(response) -> str:
    try:
        body = response.json()
        return (body.get("error") or {}).get("message") or response.text[:300]
    except Exception:
        return response.text[:300] if hasattr(response, "text") else "unknown error"


def _save_response_image(response, *, prefix: str) -> Path:
    content_type = response.headers.get("content-type", "")
    ext = _content_type_extension(content_type)
    return _save_binary_image(response.content, prefix=prefix, extension=ext)


def check_image_edit_requirements() -> bool:
    """Tool-availability gate. Available iff VENICE_API_KEY is set."""
    api_key, _ = _resolve_credentials()
    return bool(api_key)


# ---------------------------------------------------------------------------
# image_upscale
# ---------------------------------------------------------------------------


def image_upscale_tool(
    image: str,
    scale: int = 2,
    enhance: bool = False,
    enhance_prompt: Optional[str] = None,
    enhance_creativity: Optional[float] = None,
    replication: Optional[float] = None,
) -> str:
    """Upscale or enhance an image via Venice ``/image/upscale``."""
    api_key, base_url = _resolve_credentials()
    if not api_key:
        return _error(
            "VENICE_API_KEY not set. Configure Venice in `hermes model` first.",
            tool="image_upscale",
            error_type="missing_api_key",
        )

    try:
        image_bytes, image_name = _open_image_for_upload(image)
    except Exception as exc:
        return _error(f"Could not read image: {exc}", tool="image_upscale", error_type="bad_input")
    image_bytes, image_name = _prepare_upload_bytes(image_bytes, image_name, base_url)

    if isinstance(scale, bool) or not isinstance(scale, int):
        try:
            scale = int(scale) if not isinstance(scale, bool) and scale is not None else 2
        except (TypeError, ValueError):
            scale = 2
    if scale < 1 or scale > 4:
        scale = max(1, min(4, scale))
    if scale == 1 and not enhance:
        enhance = True
    if scale > 1 and enhance:
        # Venice rejects scale>1 + enhance=true; force enhance off for upscale-only.
        enhance = False

    data: Dict[str, str] = {"scale": str(scale), "enhance": "true" if enhance else "false"}
    if enhance:
        if isinstance(enhance_prompt, str) and enhance_prompt.strip():
            data["enhancePrompt"] = enhance_prompt.strip()[:1500]
        if isinstance(enhance_creativity, (int, float)):
            data["enhanceCreativity"] = f"{max(0.0, min(1.0, float(enhance_creativity))):.3f}"
    if isinstance(replication, (int, float)):
        data["replication"] = f"{max(0.0, min(1.0, float(replication))):.3f}"

    try:
        response = _post_multipart(
            "/image/upscale",
            image_bytes=image_bytes, image_name=image_name,
            data_fields=data, api_key=api_key, base_url=base_url,
        )
    except Exception as exc:
        return _error(f"Venice request failed: {exc}", tool="image_upscale", error_type="connection_error")

    if response.status_code != 200:
        if _is_payload_too_large(response):
            return _error(_TOO_LARGE_MESSAGE, tool="image_upscale", error_type="image_too_large")
        return _error(
            f"Venice upscale failed ({response.status_code}): {_decode_error_message(response)}",
            tool="image_upscale", error_type="api_error",
        )

    try:
        saved = _save_response_image(response, prefix="venice_upscale")
    except Exception as exc:
        return _error(f"Could not save image: {exc}", tool="image_upscale", error_type="io_error")

    return _success(
        str(saved),
        tool="image_upscale",
        extra={"scale": scale, "enhance": enhance},
    )


IMAGE_UPSCALE_SCHEMA = {
    "name": "image_upscale",
    "description": (
        "Upscale or enhance an existing image. Returns the saved upscaled "
        "image at an absolute path. Use scale=2 to double resolution; "
        "scale=1 with enhance=true to enhance without upsizing."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "image": {
                "type": "string",
                "description": "Image input: absolute file path, HTTPS URL, or base64-encoded bytes.",
            },
            "scale": {
                "type": "integer",
                "description": "Upscale factor (1-4). scale=1 requires enhance=true.",
                "default": 2,
            },
            "enhance": {
                "type": "boolean",
                "description": "Apply Venice's enhancement pass. Required when scale=1.",
                "default": False,
            },
            "enhance_prompt": {
                "type": "string",
                "description": "Optional style descriptor (e.g. 'gold', 'marble'). Max 1500 chars.",
            },
            "enhance_creativity": {
                "type": "number",
                "description": "0-1, how much enhancement modifies the image. Default 0.5.",
            },
            "replication": {
                "type": "number",
                "description": "0-1, preserve original noise/lines. Default 0.35.",
            },
        },
        "required": ["image"],
    },
}


registry.register(
    name="image_upscale",
    toolset="image_gen",
    schema=IMAGE_UPSCALE_SCHEMA,
    handler=lambda args, **kw: image_upscale_tool(**(args or {})),
    check_fn=check_image_edit_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="🔍",
)


# ---------------------------------------------------------------------------
# image_edit  (inpaint / restyle)
# ---------------------------------------------------------------------------


def image_edit_tool(
    image: str,
    prompt: str,
    model: Optional[str] = None,
    aspect_ratio: str = "auto",
    resolution: Optional[str] = None,
    output_format: Optional[str] = None,
) -> str:
    """Edit / restyle an image with a text prompt via Venice ``/image/edit``."""
    api_key, base_url = _resolve_credentials()
    if not api_key:
        return _error(
            "VENICE_API_KEY not set. Configure Venice in `hermes model` first.",
            tool="image_edit", error_type="missing_api_key",
        )

    if not isinstance(prompt, str) or not prompt.strip():
        return _error("prompt is required", tool="image_edit", error_type="missing_prompt")

    try:
        image_bytes, image_name = _open_image_for_upload(image)
    except Exception as exc:
        return _error(f"Could not read image: {exc}", tool="image_edit", error_type="bad_input")
    image_bytes, image_name = _prepare_upload_bytes(image_bytes, image_name, base_url)

    chosen_model = _resolve_edit_model(model)

    data: Dict[str, str] = {
        "model": chosen_model,
        "prompt": prompt.strip()[:32_000],
    }
    # "auto" tells Venice to keep the source frame - which is what we want for
    # an identity-preserving edit - but not every model accepts the literal
    # "auto" value (qwen-image-2-edit 400s on it). So only send a *concrete*
    # ratio; omitting it lets the model preserve the source aspect.
    requested_ar = aspect_ratio.strip() if isinstance(aspect_ratio, str) and aspect_ratio.strip() else "auto"
    if requested_ar and requested_ar.lower() != "auto":
        data["aspect_ratio"] = requested_ar
    if isinstance(resolution, str) and resolution.strip():
        data["resolution"] = resolution.strip()
    if isinstance(output_format, str) and output_format.strip():
        data["output_format"] = output_format.strip()

    try:
        response = _post_multipart(
            "/image/edit",
            image_bytes=image_bytes, image_name=image_name,
            data_fields=data, api_key=api_key, base_url=base_url,
        )
    except Exception as exc:
        return _error(f"Venice request failed: {exc}", tool="image_edit", error_type="connection_error")

    if response.status_code != 200:
        if _is_payload_too_large(response):
            return _error(_TOO_LARGE_MESSAGE, tool="image_edit", error_type="image_too_large")
        return _error(
            f"Venice edit failed ({response.status_code}): {_decode_error_message(response)}",
            tool="image_edit", error_type="api_error",
        )

    try:
        saved = _save_response_image(response, prefix=f"venice_edit_{chosen_model}")
    except Exception as exc:
        return _error(f"Could not save image: {exc}", tool="image_edit", error_type="io_error")

    return _success(
        str(saved),
        tool="image_edit",
        model=chosen_model,
        extra={"aspect_ratio": data.get("aspect_ratio", "auto")},
    )


IMAGE_EDIT_SCHEMA = {
    "name": "image_edit",
    "description": (
        "Edit / transform an EXISTING image while preserving it - the source "
        "image is used as a reference and only what you ask for changes. This is "
        "reference-conditioned generation: pass the prior image plus an "
        "instruction. Use it whenever the user wants to modify an image they "
        "already have: 'move the subject to the right', 'make the sky purple', "
        "'replace the background', 'change the hair color', 'remove the person', "
        "'add a hat'. ALWAYS prefer this over image_generate for changes to an "
        "existing image - regenerating from a text prompt produces a DIFFERENT "
        "image and loses the original composition. Defaults to a strong "
        "identity-preserving model matched to your generation model. Returns the "
        "saved edited image."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "image": {
                "type": "string",
                "description": "Source image: file path, HTTPS URL, or base64.",
            },
            "prompt": {
                "type": "string",
                "description": "Text instructions for the edit. Short and descriptive works best.",
            },
            "model": {
                "type": "string",
                "description": "Venice edit model (defaults to firered-image-edit).",
            },
            "aspect_ratio": {
                "type": "string",
                "description": "auto | 1:1 | 3:2 | 16:9 | 21:9 | 9:16 | 2:3 | 3:4 | 4:5",
                "default": "auto",
            },
            "resolution": {
                "type": "string",
                "description": "1K | 2K | 4K (tier models only).",
            },
            "output_format": {
                "type": "string",
                "description": "jpeg | png | webp (default: webp).",
            },
        },
        "required": ["image", "prompt"],
    },
}


registry.register(
    name="image_edit",
    toolset="image_gen",
    schema=IMAGE_EDIT_SCHEMA,
    handler=lambda args, **kw: image_edit_tool(**(args or {})),
    check_fn=check_image_edit_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="🖌️",
)


# ---------------------------------------------------------------------------
# image_compose  (multi-edit: 1-3 layered images)
# ---------------------------------------------------------------------------


def image_compose_tool(
    images: List[str],
    prompt: str,
    model: Optional[str] = None,
    aspect_ratio: str = "auto",
    resolution: Optional[str] = None,
    output_format: Optional[str] = None,
) -> str:
    """Compose 1-3 images into a single output via Venice ``/image/multi-edit``.

    The first image is the base; subsequent ones are edit layers. Venice
    accepts base64 strings or HTTP URLs (NOT file uploads here), so we
    encode local paths into base64 before sending.
    """
    api_key, base_url = _resolve_credentials()
    if not api_key:
        return _error(
            "VENICE_API_KEY not set. Configure Venice in `hermes model` first.",
            tool="image_compose", error_type="missing_api_key",
        )

    if not isinstance(images, list) or not images:
        return _error("images must be a non-empty list (1-3 entries)", tool="image_compose", error_type="bad_input")
    if len(images) > 3:
        return _error("Venice multi-edit supports at most 3 images", tool="image_compose", error_type="too_many_images")

    if not isinstance(prompt, str) or not prompt.strip():
        return _error("prompt is required", tool="image_compose", error_type="missing_prompt")

    # Managed proxy (Vercel) caps the whole JSON body at 4.5 MB and base64
    # inflates raw bytes by ~4/3, so budget the *raw* bytes across all inlined
    # images at ~3 MB total (URLs aren't inlined, so they don't count).
    inline_count = sum(
        1 for e in images if isinstance(e, str) and not _is_http_url(e.strip())
    )
    per_image_raw_budget = (
        max(300_000, 3_000_000 // max(1, inline_count))
        if _is_managed_proxy(base_url)
        else 0
    )

    encoded: List[str] = []
    for entry in images:
        if not isinstance(entry, str) or not entry.strip():
            return _error("Each image entry must be a non-empty string", tool="image_compose", error_type="bad_input")
        candidate = entry.strip()
        if _is_http_url(candidate):
            encoded.append(candidate)
            continue
        try:
            data_bytes, _ = _open_image_for_upload(candidate)
        except Exception as exc:
            return _error(f"Could not read image '{entry}': {exc}", tool="image_compose", error_type="bad_input")
        if per_image_raw_budget:
            data_bytes = _shrink_image_bytes(data_bytes, per_image_raw_budget)
        encoded.append(base64.b64encode(data_bytes).decode("ascii"))

    chosen_model = _resolve_edit_model(model)

    payload: Dict[str, Any] = {
        "modelId": chosen_model,
        "prompt": prompt.strip()[:32_000],
        "images": encoded,
    }
    requested_ar = aspect_ratio.strip() if isinstance(aspect_ratio, str) and aspect_ratio.strip() else "auto"
    if requested_ar and requested_ar.lower() != "auto":
        payload["aspect_ratio"] = requested_ar
    if isinstance(resolution, str) and resolution.strip():
        payload["resolution"] = resolution.strip()
    if isinstance(output_format, str) and output_format.strip():
        payload["output_format"] = output_format.strip()

    try:
        import requests

        response = requests.post(
            f"{base_url}/image/multi-edit",
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "User-Agent": "hermes-agent/image-compose-venice",
            },
            json=payload,
            timeout=240,
            allow_redirects=False,
        )
    except Exception as exc:
        return _error(f"Venice request failed: {exc}", tool="image_compose", error_type="connection_error")

    if response.status_code != 200:
        if _is_payload_too_large(response):
            return _error(_TOO_LARGE_MESSAGE, tool="image_compose", error_type="image_too_large")
        return _error(
            f"Venice multi-edit failed ({response.status_code}): {_decode_error_message(response)}",
            tool="image_compose", error_type="api_error",
        )

    try:
        saved = _save_response_image(response, prefix=f"venice_compose_{chosen_model}")
    except Exception as exc:
        return _error(f"Could not save image: {exc}", tool="image_compose", error_type="io_error")

    return _success(
        str(saved),
        tool="image_compose",
        model=chosen_model,
        extra={"image_count": len(encoded), "aspect_ratio": payload.get("aspect_ratio", "auto")},
    )


IMAGE_COMPOSE_SCHEMA = {
    "name": "image_compose",
    "description": (
        "Combine 1-3 images into a single composition guided by a text prompt. "
        "The first image is the base; additional images are layered edits. "
        "Use for 'put this product on this background', 'merge style of A with subject of B', etc."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "images": {
                "type": "array",
                "description": "1-3 source images. Each is a file path, HTTPS URL, or base64.",
                "items": {"type": "string"},
                "maxItems": 3,
                "minItems": 1,
            },
            "prompt": {
                "type": "string",
                "description": "How to combine / edit the images.",
            },
            "model": {
                "type": "string",
                "description": "Venice edit model (defaults to firered-image-edit).",
            },
            "aspect_ratio": {
                "type": "string",
                "description": "auto | 1:1 | 3:2 | 16:9 | 21:9 | 9:16 | 2:3 | 3:4 | 4:5",
                "default": "auto",
            },
            "resolution": {
                "type": "string",
                "description": "1K | 2K | 4K (tier models only).",
            },
            "output_format": {
                "type": "string",
                "description": "jpeg | png | webp.",
            },
        },
        "required": ["images", "prompt"],
    },
}


registry.register(
    name="image_compose",
    toolset="image_gen",
    schema=IMAGE_COMPOSE_SCHEMA,
    handler=lambda args, **kw: image_compose_tool(**(args or {})),
    check_fn=check_image_edit_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="🧩",
)


# ---------------------------------------------------------------------------
# image_remove_background
# ---------------------------------------------------------------------------


def image_remove_background_tool(image: str) -> str:
    """Remove the background from an image via Venice ``/image/background-remove``.

    Returns a PNG with a transparent background.
    """
    api_key, base_url = _resolve_credentials()
    if not api_key:
        return _error(
            "VENICE_API_KEY not set. Configure Venice in `hermes model` first.",
            tool="image_remove_background", error_type="missing_api_key",
        )

    candidate = image.strip() if isinstance(image, str) else ""
    if not candidate:
        return _error("image is required", tool="image_remove_background", error_type="bad_input")

    # Venice accepts either `image` (multipart/base64) OR `image_url`. Prefer
    # image_url for HTTPS inputs to avoid re-downloading.
    if _is_http_url(candidate):
        try:
            import requests

            response = requests.post(
                f"{base_url}/image/background-remove",
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                    "User-Agent": "hermes-agent/image-bg-remove-venice",
                },
                json={"image_url": candidate},
                timeout=180,
                allow_redirects=False,
            )
        except Exception as exc:
            return _error(f"Venice request failed: {exc}", tool="image_remove_background", error_type="connection_error")
    else:
        try:
            image_bytes, image_name = _open_image_for_upload(candidate)
        except Exception as exc:
            return _error(f"Could not read image: {exc}", tool="image_remove_background", error_type="bad_input")
        image_bytes, image_name = _prepare_upload_bytes(image_bytes, image_name, base_url)
        try:
            response = _post_multipart(
                "/image/background-remove",
                image_bytes=image_bytes, image_name=image_name,
                data_fields={}, api_key=api_key, base_url=base_url,
            )
        except Exception as exc:
            return _error(f"Venice request failed: {exc}", tool="image_remove_background", error_type="connection_error")

    if response.status_code != 200:
        if _is_payload_too_large(response):
            return _error(_TOO_LARGE_MESSAGE, tool="image_remove_background", error_type="image_too_large")
        return _error(
            f"Venice background-remove failed ({response.status_code}): {_decode_error_message(response)}",
            tool="image_remove_background", error_type="api_error",
        )

    try:
        # Always saved as .png since Venice returns transparent PNG.
        saved = _save_binary_image(response.content, prefix="venice_bgremove", extension="png")
    except Exception as exc:
        return _error(f"Could not save image: {exc}", tool="image_remove_background", error_type="io_error")

    return _success(str(saved), tool="image_remove_background")


IMAGE_REMOVE_BACKGROUND_SCHEMA = {
    "name": "image_remove_background",
    "description": (
        "Remove the background from an image. Returns a PNG with a "
        "transparent background, saved as an absolute file path."
    ),
    "parameters": {
        "type": "object",
        "properties": {
            "image": {
                "type": "string",
                "description": "Image input: file path, HTTPS URL, or base64.",
            },
        },
        "required": ["image"],
    },
}


registry.register(
    name="image_remove_background",
    toolset="image_gen",
    schema=IMAGE_REMOVE_BACKGROUND_SCHEMA,
    handler=lambda args, **kw: image_remove_background_tool(**(args or {})),
    check_fn=check_image_edit_requirements,
    requires_env=["VENICE_API_KEY"],
    is_async=False,
    emoji="✂️",
)
