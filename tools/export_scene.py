"""Export the original simulation's geometry and motion for the WebGL renderer."""
import gzip
import importlib.util
import json
import math
from pathlib import Path
import re
import sys

import numpy as np


class Buffer:
    def write(self, data):
        self.data = data


class Program(dict):
    def __init__(self):
        super().__init__(SH=Buffer())
        self.values = {}

    def render(self, *_args, **_kwargs):
        pass


class Drawing:
    def use(self):
        pass

    def enable(self, _flags):
        pass

    def disable(self, _flags):
        pass


def web_shader(source):
    # Desktop GLSL leaves reversed smoothstep and negative bases in pow undefined.
    # Define the operations the original renderer uses so ANGLE gives the same result.
    def squares(text):
        result, end = [], 0
        for match in re.finditer(r"\bpow\(", text):
            if match.start() < end:
                continue
            level, comma = 1, None
            for index in range(match.end(), len(text)):
                character = text[index]
                if character == "(":
                    level += 1
                elif character == ")":
                    level -= 1
                    if level == 0:
                        break
                elif level == 1 and character == ",":
                    comma = index
            if comma and text[comma + 1:index].strip() in {"2.", "2.0"}:
                result.extend([text[end:match.start()], "sq(", squares(text[match.end():comma]), ")"])
                end = index + 1
        return "".join([*result, text[end:]])

    source = squares(source).replace("smoothstep(", "ramp(")
    source = source.replace("const vec3 KEY = normalize", "vec3 KEY = normalize")
    storage = {
        "TR": ("Tri", "gTriangles", "triangleAt"),
        "M": ("vec4", "gPose", "poseAt"),
        "F": ("vec4", "gField", "fieldAt"),
        "ORD": ("ivec2", "gOrder", "orderAt"),
        "PT": ("vec4", "gParts", "partAt"),
    }
    for key, (kind, sampler, function) in storage.items():
        def define(_match):
            if key == "TR":
                reads = ", ".join(f"lookup({sampler}, i*9+{n})" for n in range(9))
                return f"uniform highp sampler2D {sampler};\nTri {function}(int i) {{ return Tri({reads}); }}"
            value = f"lookup({sampler}, i)"
            if kind == "ivec2":
                value = f"ivec2({value}.xy)"
            return f"uniform highp sampler2D {sampler};\n{kind} {function}(int i) {{ return {value}; }}"

        source = re.sub(
            rf"layout\(std430, binding = \d+\) buffer \w+\s*{{\s*{kind}\s+{key}\[\];\s*}};",
            define, source,
        )
        source = re.sub(rf"\b{key}\[([^\]]+)\]", rf"{function}(\1)", source)
    common = """#version 300 es
precision highp float;
precision highp int;
float sq(float x) { return x*x; }
float ramp(float a, float b, float x) {
    float t = clamp((x-a)/(b-a), 0., 1.);
    return t*t*(3.-2.*t);
}
vec4 lookup(highp sampler2D s, int offset) {
    int width = textureSize(s, 0).x;
    return texelFetch(s, ivec2(offset%width, offset/width), 0);
}
"""
    return source.replace("#version 430\n", common, 1)


ANTIALIAS = """#version 300 es
precision highp float;
uniform sampler2D S;
in vec2 uv;
out vec4 o;

float luma(vec3 color) {
    return dot(color, vec3(.299, .587, .114));
}

void main() {
    vec2 px = 1. / vec2(textureSize(S, 0));
    vec3 center = texture(S, uv).rgb;
    vec3 nw = texture(S, uv + vec2(-1., 1.) * px).rgb;
    vec3 ne = texture(S, uv + vec2(1., 1.) * px).rgb;
    vec3 sw = texture(S, uv + vec2(-1., -1.) * px).rgb;
    vec3 se = texture(S, uv + vec2(1., -1.) * px).rgb;
    float mid = luma(center), nwl = luma(nw), nel = luma(ne), swl = luma(sw), sel = luma(se);
    float low = min(mid, min(min(nwl, nel), min(swl, sel)));
    float high = max(mid, max(max(nwl, nel), max(swl, sel)));
    if (high - low < max(.038, high * .16)) {
        vec3 sharpened = center + .17 * (center - (nw + ne + sw + se) * .25);
        o = vec4(clamp(sharpened, 0., 1.), 1.);
        return;
    }
    vec2 direction = vec2(-((nwl + nel) - (swl + sel)), (nwl + swl) - (nel + sel));
    float scale = max((nwl + nel + swl + sel) * .03125, .0078125);
    direction = clamp(direction / (min(abs(direction.x), abs(direction.y)) + scale), -6., 6.) * px;
    vec3 near = (texture(S, uv - direction / 6.).rgb + texture(S, uv + direction / 6.).rgb) * .5;
    vec3 wide = near * .5 + .25 * (texture(S, uv - direction * .5).rgb + texture(S, uv + direction * .5).rgb);
    float candidate = luma(wide);
    o = vec4(candidate < low || candidate > high ? near : wide, 1.);
}
"""


def export(source_path, target):
    spec = importlib.util.spec_from_file_location("ice_flower", source_path)
    original = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(original)

    flower = original.Flower()
    grains, normals, goals, rng = original.make_grains(flower)
    field, order = original.make_field()
    scene = original.Scene.__new__(original.Scene)
    scene.parts = flower.parts
    scene.flakes = original.Flakes(flower, goals)
    scene.flowers = len(field)
    scene.sort_table(flower, field)

    R0 = scene.upright(1.)[0]
    want = [math.atan2(*(R0.T @ (math.cos(m["yaw"]), 0, math.sin(m["yaw"])))[[2, 0]]) for m in scene.parts[:6]]
    scene.aim, free = [], list(want)
    for az, *_ in original.SHARDS:
        nearest = min(free or want, key=lambda w: abs(math.remainder(w - az, math.tau)))
        if nearest in free:
            free.remove(nearest)
        scene.aim.append(az + math.remainder(nearest - az, math.tau))

    scene.ctx = scene.f_hdr = Drawing()
    scene.p_grain, scene.p_frost, scene.p_world, scene.p_gem, scene.p_ice = (Program() for _ in range(5))
    scene.p_sprite = scene.v_sprite = scene.v_frost = Program()
    scene.pose_buf, scene.sprite_buf = Buffer(), Buffer()
    scene.snowfall = lambda *_: np.empty((0, 8))
    sprite_positions = []

    def track_sprite_projection(points, camera):
        x, y, depth = original.Scene.project(points, camera)
        sprite_positions.append(np.column_stack([points, depth]))
        return x, y, depth

    scene.project = track_sprite_projection
    scene.quad = scene.draw_grains = lambda *_: None
    scene.draw_ice = lambda _time, _cam, _mirror, shared: scene.p_ice.values.update(shared)
    scene.finish = lambda: None
    scene.put = lambda program, **values: program.values.update(values)

    frames, poses, shards, sprites, sprite_world, offsets = [], [], [], [], [], [0]
    uniform_names = None
    for i in range(original.FRAMES):
        t = i / original.FPS
        scene.p_gem["SH"].data = original.SIDES.astype("f4").tobytes()
        sprite_positions.clear()
        scene.render(t)
        values = {**scene.p_grain.values, **scene.p_world.values, **scene.p_frost.values}
        if uniform_names is None:
            uniform_names = {key: int(np.size(value)) for key, value in values.items()}
        frames.append(np.concatenate([np.atleast_1d(values[key]) for key in uniform_names]))
        poses.append(np.frombuffer(scene.pose_buf.data, dtype="f4"))
        shards.append(np.frombuffer(scene.p_gem["SH"].data, dtype="f4"))
        sprite = np.frombuffer(scene.sprite_buf.data, dtype="f4")
        sprites.append(sprite)
        if sprite_positions:
            sprite_world.append(np.concatenate(sprite_positions)[:len(sprite) // 8])
        offsets.append(offsets[-1] + len(sprite) // 8)

    # Preserve every field flower and the original main mesh. Thin particle counts
    # for browser GPUs, keeping the source's stable seeded distribution.
    sample_count = 76000
    sample = order[:sample_count]
    parts = [(m["first"], m["count"], m["born"], m["free"]) for m in flower.parts]
    frost = original.make_frost(rng, flower.frost)[::3, :4]
    snow_rng = np.random.default_rng(14)
    count = original.SNOW
    snow = [snow_rng.uniform(-11, 11, count), snow_rng.uniform(0, original.SNOW_TOP, count),
            snow_rng.uniform(-22, 6.5, count), 3.4 + 8.5 * snow_rng.random(count) ** 3]
    snow.extend(snow_rng.uniform(0, math.tau, (count, 3)).T)
    snow.extend(snow_rng.uniform(.06, .22, (count, 2)).T)
    snow.extend(snow_rng.integers(1, 4, (count, 2)).T)
    snow.append(snow_rng.choice([-2, -1, 1, 2], count))

    arrays = {
        "triangles": flower.tris, "parts": parts, "field": field, "where": scene.where,
        "body": original.BODY, "grains": np.column_stack([grains[sample], normals[sample]]),
        "frost": frost, "snow": np.column_stack(snow)[::2], "frames": frames, "poses": poses,
        "shards": shards, "spriteOffsets": offsets, "sprites": np.concatenate(sprites),
        "spriteWorld": np.concatenate(sprite_world),
    }
    widths = dict(triangles=36, parts=4, field=8, where=3, body=4, grains=22, frost=4,
                  snow=12, frames=len(frames[0]), poses=len(poses[0]), shards=len(shards[0]),
                  spriteOffsets=1, sprites=8, spriteWorld=4)
    half_precision = {"grains", "frost", "snow", "where", "poses", "sprites", "spriteWorld"}
    temporal = {"where", "frost", "frames", "poses", "shards", "spriteOffsets"}
    separated = {"field", "snow", "sprites", "spriteWorld"}

    def pack(values, detail=False):
        metadata, chunks, cursor = {}, [], 0
        for name, value in values.items():
            word_size = 2 if name in half_precision else 4
            width = widths[name]
            data = np.asarray(value, dtype=f"<f{word_size}").reshape(-1, width)
            codec = "raw"
            if name in temporal or name in separated or (detail and name == "grains"):
                # Reorder the original float bits by column and significance.
                # For moving columns, store modular deltas since neighbors repeat.
                columns = data.view(f"<u{word_size}").T.copy()
                if name in temporal:
                    codec = "delta"
                    delta = columns[:, 1:] - columns[:, :-1]
                    columns[:, 1:] = (delta << 1) ^ (0 - (delta >> (word_size * 8 - 1)))
                else:
                    codec = "shuffle"
                payload = columns.view("u1").reshape(width, len(data), word_size).transpose(0, 2, 1).tobytes()
            else:
                payload = data.tobytes()
            metadata[name] = [cursor, data.size, word_size, width, codec]
            chunks.append(payload)
            cursor += len(payload)
        return metadata, gzip.compress(b"".join(chunks), compresslevel=8, mtime=0)

    detail, detail_payload = pack({key: arrays[key] for key in ("grains", "frost")}, detail=True)
    (target / "detail-packed.bin.gz").write_bytes(detail_payload)
    arrays["grains"] = arrays["grains"][:6000]
    arrays["frost"] = arrays["frost"][::7]
    metadata, core_payload = pack(arrays)
    part_size = 112 * 1024
    startup = []
    for index, offset in enumerate(range(0, len(core_payload), part_size)):
        name = f"core-packed-{index}.bin"
        payload = core_payload[offset:offset + part_size]
        (target / name).write_bytes(payload)
        startup.append([f"./{name}", len(payload)])
    html_path = target / "index.html"
    html = html_path.read_text(encoding="utf-8-sig")
    preloads = ['  <link rel="preload" as="fetch" href="./scene.json?v=startup" crossorigin fetchpriority="high">']
    preloads.extend(f'  <link rel="preload" as="fetch" href="{url}" crossorigin fetchpriority="low">'
                    for url, _ in startup)
    preload_html = "\n".join(preloads)
    html = re.sub(r"(<!-- scene preloads -->).*?(<!-- end scene preloads -->)",
                  lambda match: f"{match[1]}\n{preload_html}\n  {match[2]}", html, flags=re.S)
    html_path.write_text(html, encoding="utf-8")

    shaders = {}
    names = ("QUAD", "WORLD", "GEM", "ICE_VS", "ICE_FS", "GRAIN_VS", "GRAIN_FS",
             "FROST_VS", "SPRITE_VS", "SPRITE_FS", "DOWN", "UP", "FINAL")
    for name in names:
        shader = web_shader(getattr(original, name))
        if name == "FINAL":
            shader = shader.replace("vec3(.85, .97, 1.12)*.24", "vec3(.79, 1.03, 1.20)*.29")
            shader = shader.replace("x = 1.-exp(-1.45*c)", "x = 1.-exp(-1.55*c)")
            shader = shader.replace("vec3(.0010, .0022, .0085)", "vec3(.0007, .0018, .0050)")
            shader = shader.replace("1.-.55*dot", "1.-.39*dot")
        if name == "WORLD":
            shader = shader.replace("out vec4 o;", "uniform vec3 uTouch;\nout vec4 o;")
            shader = shader.replace(
                "    // light of the crystal on the ice",
                """    if (uTouch.z >= 0.) {
        float age = uTouch.z, distanceFromTouch = length(g-uTouch.xy);
        float radius = 3.1*age;
        float wavefront = distanceFromTouch-radius;
        float band = exp(-sq(wavefront/(.037+.08*age)));
        float tail = exp(-sq((wavefront+.24+.22*age)/(.055+.10*age)));
        float glint = .38+.62*vn(g*19.);
        c += vec3(.13, .55, .95)*(band+.32*tail)*glint*exp(-age*1.45)*nr;
    }
    // light of the crystal on the ice""",
            )
            shader = shader.replace("vec3(.10, 1.0, .72)", "vec3(.14, 1.08, .86)")
        if name == "GEM":
            # Vary these loop bounds at runtime so drivers do not expand the
            # nested crystal ray tracer into a very large shader on startup.
            shader = shader.replace("uniform mat3 CR;", "uniform mat3 CR;\nuniform int uBounces, uSamples, uBudSteps;")
            shader = shader.replace("b<6; b++", "b<uBounces; b++")
            shader = shader.replace("i<4; i++) {\n        vec2 j", "i<uSamples; i++) {\n        vec2 j")
            shader = shader.replace("b<2 ? 56 : 22", "b<2 ? uBudSteps : (uBudSteps*3)/8")
            shader = shader.replace("o = s*.25", "o = (s/float(uSamples))")
        if name in {"GRAIN_VS", "FROST_VS", "SPRITE_VS"}:
            shader = shader.replace("out vec3 col;", "uniform float uPointScale;\nout vec3 col;")
            shader = shader.replace("gl_PointSize = PS;", "gl_PointSize = uPointScale * PS;")
            shader = shader.replace("gl_PointSize = 5.;", "gl_PointSize = uPointScale * 5.;")
            shader = shader.replace("gl_PointSize = max(a.z, 5.)+2.;", "gl_PointSize = uPointScale * (max(a.z, 5.)+2.);")
        if name in {"GRAIN_VS", "FROST_VS"}:
            shader = shader.replace("out vec3 col;", "uniform float uGain;\nout vec3 col;")
            shader = shader.replace("col = C;", "col = C * uGain;")
            shader = shader.replace("gl_PointSize = uPointScale * 5.;", "gl_PointSize = uPointScale * 5.;\n    col *= uGain;")
        shaders[name] = shader
    shaders["ANTIALIAS"] = ANTIALIAS
    manifest = dict(arrays=metadata, detail=detail, startup=startup, uniforms=uniform_names, shaders=shaders, fps=original.FPS,
                    frames=original.FRAMES, beats=original.BEATS, tFree=original.T_FREE,
                    solid=original.SOLID0, fieldEnd=original.FIELD_END, parts=len(parts),
                    mirrors=[original.curve(i / original.FPS, (3.2, .17), (6.2, .42),
                                           (9.8, .42), (12, .17)) for i in range(original.FRAMES)],
                    dim=[original.curve(i / original.FPS, (3.9, 1), (6.2, .66), (9.8, .66),
                                       (11.6, 1)) for i in range(original.FRAMES)])
    (target / "scene.json").write_text(json.dumps(manifest, separators=(",", ":")), encoding="utf-8")
    print(f"{len(flower.tris):,} triangles, {len(field)} field flowers, {len(sprites)} time samples")


if __name__ == "__main__":
    export(Path(sys.argv[1]).resolve(), Path(__file__).resolve().parents[1])
