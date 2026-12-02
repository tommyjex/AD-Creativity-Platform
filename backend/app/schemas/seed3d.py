"""Seed3D 3.0 contract verified against the official early-access documentation."""

from typing import Literal

SEED3D_MODEL = "doubao-seed3d-3-0-261128"
SEED3D_CONTRACT_VERSION = "seed3d-3.0-20261202-v2"
SEED3D_GEOMETRY_QUALITIES = ("low", "medium", "high", "xhigh", "ultra")
SEED3D_TEXTURE_RESOLUTIONS = ("4K", "8K")
SEED3D_FILE_FORMATS = ("glb", "fbx", "obj", "3mf", "usd", "usdz")
SEED3D_REFERENCE_ROLES = (
    "front_view", "back_view", "left_view", "right_view", "top_view", "bottom_view",
)
SEED3D_MIN_REFERENCE_IMAGES = 1
SEED3D_MAX_REFERENCE_IMAGES = 6

Seed3DModel = Literal["doubao-seed3d-3-0-261128"]
Seed3DGeometryQuality = Literal["low", "medium", "high", "xhigh", "ultra"]
Seed3DTextureResolution = Literal["4K", "8K"]
Seed3DFileFormat = Literal["glb", "fbx", "obj", "3mf", "usd", "usdz", "stl"]
Seed3DTaskMode = Literal["image_to_mesh", "image_to_textured", "mesh_to_texture"]
Seed3DGeometryDetail = Literal["smooth", "micro"]
SEED3D_DEFAULT_MODE = "image_to_textured"
SEED3D_MESH_PORT = "mesh_to_texture"
SEED3D_FACE_RANGES = {
    "low": (10000, 500000), "medium": (30000, 1000000),
    "high": (30000, 2000000), "xhigh": (1500000, 2500000),
    "ultra": (2000000, 3500000),
}
Seed3DReferenceRole = Literal[
    "front_view", "back_view", "left_view", "right_view", "top_view", "bottom_view",
]

SEED3D_DEFAULT_CONFIG = {
    "model": SEED3D_MODEL,
    "geometry_quality": "medium",
    "texture_resolution": "4K",
    "file_format": "glb",
}


def seed3d_effective_parameters(config: dict) -> dict:
    mode = config.get("task_mode") or SEED3D_DEFAULT_MODE
    model_format = config.get("file_format")
    if mode not in ("image_to_mesh", SEED3D_DEFAULT_MODE, SEED3D_MESH_PORT):
        raise ValueError("Unsupported Seed3D task mode.")
    if model_format not in SEED3D_FILE_FORMATS and not (
        model_format == "stl" and mode == "image_to_mesh"
    ):
        raise ValueError("STL is only available for image-to-white-mesh generation.")
    if config.get("model") != SEED3D_MODEL:
        raise ValueError("Unsupported Seed3D model.")
    result = {"model": SEED3D_MODEL, "task_mode": mode, "file_format": model_format}
    if mode != SEED3D_MESH_PORT:
        quality = config.get("geometry_quality")
        if quality not in SEED3D_GEOMETRY_QUALITIES:
            raise ValueError("Select a supported geometry quality.")
        result["geometry_quality"] = quality
        face = config.get("face")
        if face is not None:
            low, high = SEED3D_FACE_RANGES[quality]
            if type(face) is not int or not low <= face <= high:
                raise ValueError(f"{quality} 档目标面数须在 {low:,}–{high:,} 之间。")
            result["face"] = face
        detail = config.get("geometry_detail")
        if detail is not None and quality in ("high", "xhigh", "ultra"):
            if detail not in ("smooth", "micro"):
                raise ValueError("Unsupported Seed3D geometry detail.")
            result["geometry_detail"] = detail
    if mode != "image_to_mesh":
        resolution = config.get("texture_resolution")
        if resolution not in SEED3D_TEXTURE_RESOLUTIONS:
            raise ValueError("Select a supported texture resolution.")
        result["texture_resolution"] = resolution
    if mode == SEED3D_MESH_PORT:
        preserve_uv = config.get("preserve_uv", False)
        if type(preserve_uv) is not bool:
            raise ValueError("UV reuse must be a boolean.")
        result["preserve_uv"] = preserve_uv
    return result


def resolve_seed3d_roles(keys: list[str], roles: dict[str, str]) -> list[str]:
    if not 1 <= len(keys) <= 6:
        raise ValueError("Seed3D requires 1 to 6 reference images")
    resolved = [roles.get(key) for key in keys]
    if len(keys) == 1 and resolved[0] is None:
        resolved = ["front_view"]
    if any(role not in SEED3D_REFERENCE_ROLES for role in resolved):
        raise ValueError("Each reference image requires an explicit view role")
    if len(set(resolved)) != len(resolved):
        raise ValueError("Reference image view roles must be unique")
    if "front_view" not in resolved:
        raise ValueError("A front_view reference image is required")
    return resolved
