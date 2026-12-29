import argparse
import json
import math
import os
import struct
import sys
import time

import bpy
from mathutils import Matrix, Vector

STRUCTURAL_FACE_THRESHOLD = 64
JOIN_BATCH_MAX_OBJECTS = 600
DECIMATE_CHUNK_MAX_FACES = 800000
MERGE_SKIP_MESH_THRESHOLD = 64
UNWELDED_VERTEX_FACE_RATIO = 2.2


def parse_args():
    argv = sys.argv
    if "--" in argv:
        argv = argv[argv.index("--") + 1 :]
    else:
        argv = []

    parser = argparse.ArgumentParser(
        description="Convert and optimize architectural 3D models into lightweight web-preview GLB."
    )
    parser.add_argument("--input", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--target-faces", type=int, default=150000)
    parser.add_argument("--max-size", type=float, default=4.0)
    parser.add_argument("--max-texture-size", type=int, default=1024)
    parser.add_argument("--image-quality", type=int, default=80)
    parser.add_argument("--draco-level", type=int, default=6)
    parser.add_argument("--no-draco", action="store_true")
    parser.add_argument("--no-normalize", action="store_true")
    parser.add_argument("--no-merge", action="store_true")
    parser.add_argument("--no-decimate", action="store_true")
    parser.add_argument("--verbose-stages", action="store_true")
    return parser.parse_args(argv)


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_model(input_path):
    extension = os.path.splitext(input_path)[1].lower()
    if extension == ".stl":
        if hasattr(bpy.ops.wm, "stl_import"):
            bpy.ops.wm.stl_import(filepath=input_path)
        else:
            bpy.ops.import_mesh.stl(filepath=input_path)
    elif extension == ".obj":
        if hasattr(bpy.ops.wm, "obj_import"):
            bpy.ops.wm.obj_import(filepath=input_path)
        else:
            bpy.ops.import_scene.obj(filepath=input_path)
    elif extension == ".dae":
        bpy.ops.wm.collada_import(filepath=input_path)
    elif extension in {".glb", ".gltf"}:
        bpy.ops.import_scene.gltf(filepath=input_path)
    else:
        raise ValueError(f"Unsupported model format: {extension}")


def mesh_objects():
    return [
        obj
        for obj in bpy.context.scene.objects
        if obj.type == "MESH" and obj.data and len(obj.data.polygons) > 0
    ]


def count_scene_stats():
    objs = mesh_objects()
    faces = sum(len(obj.data.polygons) for obj in objs)
    verts = sum(len(obj.data.vertices) for obj in objs)
    materials = len([mat for mat in bpy.data.materials if mat.users > 0])
    textures = len([img for img in bpy.data.images if img.size[0] > 0 and img.size[1] > 0])
    return {
        "meshCount": len(objs),
        "faces": faces,
        "vertices": verts,
        "materials": materials,
        "textures": textures,
    }


def ensure_clay_material():
    existing = bpy.data.materials.get("Preview Clay")
    if existing:
        return existing
    material = bpy.data.materials.new("Preview Clay")
    material.use_nodes = True
    bsdf = material.node_tree.nodes.get("Principled BSDF")
    if bsdf:
        bsdf.inputs["Base Color"].default_value = (0.86, 0.88, 0.9, 1.0)
        bsdf.inputs["Roughness"].default_value = 0.72
    material.diffuse_color = (0.86, 0.88, 0.9, 1.0)
    return material


def apply_default_material(material):
    for obj in mesh_objects():
        if not obj.data.materials:
            obj.data.materials.append(material)


def cleanup_broken_images():
    removed = 0
    for img in list(bpy.data.images):
        try:
            width, height = img.size[0], img.size[1]
        except Exception:
            width, height = 0, 0
        if width <= 0 or height <= 0:
            for mat in bpy.data.materials:
                if not mat.use_nodes or not mat.node_tree:
                    continue
                for node in list(mat.node_tree.nodes):
                    if node.type == "TEX_IMAGE" and node.image == img:
                        node.image = None
            bpy.data.images.remove(img, do_unlink=True)
            removed += 1
    return removed


def optimize_textures(max_texture_size):
    if max_texture_size <= 0:
        return 0
    resized = 0
    for img in list(bpy.data.images):
        try:
            width, height = img.size[0], img.size[1]
        except Exception:
            continue
        if width <= 0 or height <= 0:
            continue
        longest = max(width, height)
        if longest <= max_texture_size:
            continue
        scale = max_texture_size / float(longest)
        new_w = max(2, int(round(width * scale / 2.0)) * 2)
        new_h = max(2, int(round(height * scale / 2.0)) * 2)
        try:
            img.scale(new_w, new_h)
            img.pack()
            resized += 1
        except Exception as exc:
            print(f"WARN: failed to resize image {img.name}: {exc}", flush=True)
    return resized


def strip_non_mesh_objects():
    bpy.context.view_layer.update()
    to_remove = []
    for obj in list(bpy.context.scene.objects):
        if obj.type == "MESH" and obj.data and len(obj.data.polygons) > 0:
            if obj.parent is not None:
                world_matrix = obj.matrix_world.copy()
                obj.parent = None
                obj.matrix_world = world_matrix
            obj.hide_viewport = False
            obj.hide_render = False
            obj.hide_set(False)
        else:
            to_remove.append(obj)

    if to_remove:
        if hasattr(bpy.data, "batch_remove"):
            bpy.data.batch_remove(ids=to_remove)
        else:
            for obj in to_remove:
                bpy.data.objects.remove(obj, do_unlink=True)


def bake_object_world_transform(obj):
    if obj.data.users > 1:
        obj.data = obj.data.copy()
    mw = obj.matrix_world.copy()
    if mw != Matrix.Identity(4):
        obj.data.transform(mw)
        if mw.determinant() < 0:
            obj.data.flip_normals()
        obj.matrix_world = Matrix.Identity(4)


def fix_negative_determinant_objects(objs):
    fixed = 0
    for obj in objs:
        if obj.matrix_world.determinant() < 0:
            bake_object_world_transform(obj)
            fixed += 1
    return fixed


def join_objects_single_pass(objs, name):
    if not objs:
        return None
    if len(objs) == 1:
        single = objs[0]
        bake_object_world_transform(single)
        return single

    anchor_mesh = bpy.data.meshes.new(f"{name}_mesh")
    anchor = bpy.data.objects.new(name, anchor_mesh)
    bpy.context.scene.collection.objects.link(anchor)
    anchor.matrix_world = Matrix.Identity(4)

    with bpy.context.temp_override(
        active_object=anchor,
        object=anchor,
        selected_objects=[anchor] + objs,
        selected_editable_objects=[anchor] + objs,
    ):
        bpy.ops.object.join()

    return anchor


def join_objects_batched(objs, name_prefix, max_batch_objects=JOIN_BATCH_MAX_OBJECTS):
    if not objs:
        return None
    if len(objs) <= max_batch_objects:
        return join_objects_single_pass(objs, name_prefix)

    intermediates = []
    for idx in range(0, len(objs), max_batch_objects):
        batch = objs[idx : idx + max_batch_objects]
        merged = join_objects_single_pass(batch, f"{name_prefix}_b{idx // max_batch_objects}")
        if merged:
            intermediates.append(merged)

    if len(intermediates) == 1:
        return intermediates[0]
    return join_objects_single_pass(intermediates, name_prefix)


def purge_orphans():
    try:
        bpy.data.orphans_purge(do_local_ids=True, do_linked_ids=True, do_recursive=True)
    except Exception:
        pass


def apply_modifier_fast(obj, modifier):
    with bpy.context.temp_override(
        active_object=obj,
        object=obj,
        selected_objects=[obj],
        selected_editable_objects=[obj],
    ):
        bpy.ops.object.modifier_apply(modifier=modifier.name)


def weld_if_unindexed(objs, force_weld=False):
    welded = 0
    for obj in objs:
        face_count = len(obj.data.polygons)
        vert_count = len(obj.data.vertices)
        if face_count < 256:
            continue
        if not force_weld and (vert_count / float(max(1, face_count))) < UNWELDED_VERTEX_FACE_RATIO:
            continue
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        weld = obj.modifiers.new("Preview Weld", "WELD")
        weld.merge_threshold = 0.0001
        try:
            apply_modifier_fast(obj, weld)
            welded += 1
        except Exception as exc:
            print(f"WARN: weld failed on {obj.name}: {exc}", flush=True)
            if weld.name in obj.modifiers:
                obj.modifiers.remove(weld)
    return welded


def decimate_objects(objs, ratio, min_faces=120):
    if ratio >= 0.99:
        return
    for obj in objs:
        if len(obj.data.polygons) < min_faces:
            continue
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        modifier = obj.modifiers.new("Preview Decimate", "DECIMATE")
        modifier.decimate_type = "COLLAPSE"
        modifier.ratio = ratio
        modifier.use_collapse_triangulate = True
        try:
            apply_modifier_fast(obj, modifier)
        except Exception as exc:
            print(f"WARN: decimate failed on {obj.name}: {exc}", flush=True)
            if modifier.name in obj.modifiers:
                obj.modifiers.remove(modifier)


def optimize_geometry(target_faces, allow_merge=True, allow_decimate=True, force_weld=False, stage=None):
    objs = mesh_objects()
    if not objs:
        raise ValueError("No mesh objects found in the model.")

    total_faces = sum(len(o.data.polygons) for o in objs)
    needs_decimate = allow_decimate and total_faces > target_faces
    needs_merge = allow_merge and (len(objs) > MERGE_SKIP_MESH_THRESHOLD or needs_decimate)

    if not needs_merge and not needs_decimate:
        for obj in objs:
            bake_object_world_transform(obj)
        if stage:
            stage("geometry_already_light")
        return

    fix_negative_determinant_objects(objs)

    low_objs = [o for o in objs if len(o.data.polygons) <= STRUCTURAL_FACE_THRESHOLD]
    high_objs = [o for o in objs if len(o.data.polygons) > STRUCTURAL_FACE_THRESHOLD]

    if allow_merge:
        low_merged = join_objects_batched(low_objs, "StructuralLow")
        low_group = [low_merged] if low_merged else []

        high_chunks = []
        current, current_faces = [], 0
        for obj in high_objs:
            faces = len(obj.data.polygons)
            if current and (current_faces + faces > DECIMATE_CHUNK_MAX_FACES or len(current) >= JOIN_BATCH_MAX_OBJECTS):
                high_chunks.append(current)
                current, current_faces = [], 0
            current.append(obj)
            current_faces += faces
        if current:
            high_chunks.append(current)

        high_group = []
        for idx, chunk in enumerate(high_chunks):
            merged = join_objects_single_pass(chunk, f"DetailChunk_{idx}")
            if merged:
                high_group.append(merged)

        purge_orphans()
        if stage:
            stage(f"chunked low={len(low_group)} high={len(high_group)}")
    else:
        for obj in objs:
            bake_object_world_transform(obj)
        low_group = low_objs
        high_group = high_objs

    if needs_decimate:
        weld_if_unindexed(high_group, force_weld=force_weld)

        low_faces = sum(len(o.data.polygons) for o in low_group)
        high_faces = sum(len(o.data.polygons) for o in high_group)

        # Preserve architectural walls/slabs/frames intact whenever detail geometry can absorb the budget
        if high_faces > 0 and low_faces < target_faces * 0.85:
            high_target = max(int(target_faces - low_faces), int(target_faces * 0.25))
            high_ratio = max(0.005, min(1.0, high_target / float(high_faces)))
            decimate_objects(high_group, high_ratio, min_faces=120)
        else:
            if high_faces > 0:
                high_target = max(int(target_faces * 0.45), 1000)
                high_ratio = max(0.005, min(1.0, high_target / float(high_faces)))
                decimate_objects(high_group, high_ratio, min_faces=120)
            remaining = sum(len(o.data.polygons) for o in mesh_objects())
            if remaining > target_faces and low_faces > 0:
                current_high = sum(len(o.data.polygons) for o in high_group)
                low_target = max(int(target_faces - current_high), int(target_faces * 0.4))
                low_ratio = max(0.15, min(1.0, low_target / float(low_faces)))
                decimate_objects(low_group, low_ratio, min_faces=200)

        if stage:
            stage(f"decimated faces={sum(len(o.data.polygons) for o in mesh_objects())}")

    if allow_merge:
        final_parts = [o for o in (low_group + high_group) if o and o.name in bpy.data.objects and len(o.data.polygons) > 0]
        if len(final_parts) > 1:
            join_objects_single_pass(final_parts, "PreviewModel")
            purge_orphans()
            if stage:
                stage(f"final_merged meshes={len(mesh_objects())}")


def normalize_scene(max_size):
    objs = mesh_objects()
    if not objs:
        raise ValueError("No mesh objects found in the model.")

    bpy.context.view_layer.update()
    min_corner = Vector((math.inf, math.inf, math.inf))
    max_corner = Vector((-math.inf, -math.inf, -math.inf))

    for obj in objs:
        for corner in obj.bound_box:
            world = obj.matrix_world @ Vector(corner)
            min_corner.x = min(min_corner.x, world.x)
            min_corner.y = min(min_corner.y, world.y)
            min_corner.z = min(min_corner.z, world.z)
            max_corner.x = max(max_corner.x, world.x)
            max_corner.y = max(max_corner.y, world.y)
            max_corner.z = max(max_corner.z, world.z)

    center = (min_corner + max_corner) * 0.5
    size = max_corner - min_corner
    max_dimension = max(size.x, size.y, size.z)
    scale = max_size / max_dimension if max_dimension > 0 else 1.0

    norm_matrix = Matrix.Scale(scale, 4) @ Matrix.Translation(-center)

    for obj in objs:
        if obj.data.users > 1:
            obj.data = obj.data.copy()
        full_matrix = norm_matrix @ obj.matrix_world
        obj.data.transform(full_matrix)
        if full_matrix.determinant() < 0:
            obj.data.flip_normals()
        obj.matrix_world = Matrix.Identity(4)


def validate_meshes():
    repaired = 0
    for obj in mesh_objects():
        if obj.data.validate(verbose=False):
            repaired += 1
    return repaired


def export_glb(output_path, image_quality=80, draco_level=6, use_draco=True):
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    rna_props = bpy.ops.export_scene.gltf.get_rna_type().properties
    prop_names = {p.identifier for p in rna_props}

    kwargs = {
        "filepath": output_path,
        "export_format": "GLB",
        "export_apply": True,
        "export_materials": "EXPORT",
    }

    if "export_animations" in prop_names:
        kwargs["export_animations"] = False
    if "export_unused_images" in prop_names:
        kwargs["export_unused_images"] = False
    if "export_unused_textures" in prop_names:
        kwargs["export_unused_textures"] = False

    if "export_image_format" in prop_names:
        image_enum = [item.identifier for item in rna_props["export_image_format"].enum_items]
        if "WEBP" in image_enum:
            kwargs["export_image_format"] = "WEBP"
        elif "JPEG" in image_enum:
            kwargs["export_image_format"] = "JPEG"

    if "export_image_quality" in prop_names:
        kwargs["export_image_quality"] = max(10, min(100, image_quality))
    elif "export_jpeg_quality" in prop_names:
        kwargs["export_jpeg_quality"] = max(10, min(100, image_quality))

    draco_enabled = False
    if use_draco and "export_draco_mesh_compression_enable" in prop_names:
        kwargs["export_draco_mesh_compression_enable"] = True
        if "export_draco_mesh_compression_level" in prop_names:
            kwargs["export_draco_mesh_compression_level"] = max(0, min(10, draco_level))
        if "export_draco_position_quantization" in prop_names:
            kwargs["export_draco_position_quantization"] = 14
        if "export_draco_normal_quantization" in prop_names:
            kwargs["export_draco_normal_quantization"] = 10
        if "export_draco_texcoord_quantization" in prop_names:
            kwargs["export_draco_texcoord_quantization"] = 12
        draco_enabled = True

    bpy.ops.export_scene.gltf(**kwargs)
    return draco_enabled, kwargs.get("export_image_format", "AUTO")


def read_exported_glb_stats(glb_path):
    if not os.path.exists(glb_path):
        return None
    try:
        with open(glb_path, "rb") as handle:
            header = handle.read(20)
            if len(header) < 20 or header[:4] != b"glTF":
                return None
            json_length = struct.unpack("<I", header[12:16])[0]
            json_bytes = handle.read(json_length)
        gltf = json.loads(json_bytes.decode("utf-8"))
        accessors = gltf.get("accessors") or []
        meshes = gltf.get("meshes") or []
        vertices = 0
        triangles = 0
        primitives = 0
        for mesh in meshes:
            for prim in mesh.get("primitives") or []:
                primitives += 1
                pos_idx = (prim.get("attributes") or {}).get("POSITION")
                if isinstance(pos_idx, int) and 0 <= pos_idx < len(accessors):
                    vertices += int(accessors[pos_idx].get("count", 0))
                idx_acc = prim.get("indices")
                if isinstance(idx_acc, int) and 0 <= idx_acc < len(accessors):
                    triangles += int(accessors[idx_acc].get("count", 0)) // 3
                elif isinstance(pos_idx, int) and 0 <= pos_idx < len(accessors):
                    triangles += int(accessors[pos_idx].get("count", 0)) // 3
        return {
            "vertices": vertices,
            "faces": triangles,
            "meshCount": len(meshes),
            "primitiveCount": primitives,
            "materials": len(gltf.get("materials") or []),
            "textures": len(gltf.get("images") or []),
        }
    except Exception:
        return None


def main():
    started = time.time()
    args = parse_args()

    def stage(label):
        if args.verbose_stages:
            print(f"STAGE [{time.time() - started:.2f}s]: {label}", flush=True)

    input_path = os.path.abspath(args.input)
    output_path = os.path.abspath(args.output)
    extension = os.path.splitext(input_path)[1].lower()

    os.chdir(os.path.dirname(input_path))
    clear_scene()
    import_model(input_path)
    stage("imported")

    original_stats = count_scene_stats()
    if original_stats["meshCount"] == 0:
        raise ValueError("No mesh objects found in the model.")

    removed_images = cleanup_broken_images()
    apply_default_material(ensure_clay_material())
    strip_non_mesh_objects()
    stage("cleaned")

    optimize_geometry(
        target_faces=args.target_faces,
        allow_merge=not args.no_merge,
        allow_decimate=not args.no_decimate,
        force_weld=(extension == ".stl"),
        stage=stage,
    )

    if not args.no_normalize:
        normalize_scene(args.max_size)
        stage("normalized")

    resized_textures = optimize_textures(args.max_texture_size)
    stage("textures_optimized")

    validate_meshes()
    draco_enabled, image_format = export_glb(
        output_path,
        image_quality=args.image_quality,
        draco_level=args.draco_level,
        use_draco=not args.no_draco,
    )
    stage("exported")

    optimized_stats = read_exported_glb_stats(output_path) or count_scene_stats()
    duration_ms = int((time.time() - started) * 1000)
    output_size = os.path.getsize(output_path) if os.path.exists(output_path) else 0
    input_size = os.path.getsize(input_path) if os.path.exists(input_path) else 0

    metrics = {
        "inputBytes": input_size,
        "outputBytes": output_size,
        "originalFaces": original_stats["faces"],
        "optimizedFaces": optimized_stats["faces"],
        "originalVertices": original_stats["vertices"],
        "optimizedVertices": optimized_stats["vertices"],
        "originalMeshCount": original_stats["meshCount"],
        "optimizedMeshCount": optimized_stats["meshCount"],
        "materialCount": optimized_stats["materials"],
        "textureCount": optimized_stats["textures"],
        "resizedTextureCount": resized_textures,
        "removedMissingImages": removed_images,
        "dracoCompressed": draco_enabled,
        "imageFormat": image_format,
        "durationMs": duration_ms,
    }
    print("ARCHAI_METRICS_JSON:" + json.dumps(metrics), flush=True)


if __name__ == "__main__":
    main()
