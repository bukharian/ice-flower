const canvas = document.querySelector("canvas");
const status = document.querySelector("#status");
const playback = document.querySelector("#playback");
const restart = document.querySelector("#restart");
const seek = document.querySelector("#seek");
const time = document.querySelector("#time");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
const explore = document.querySelector("#explore");
const overview = document.querySelector("#overview");
const fullscreen = document.querySelector("#fullscreen");
const chapterButtons = [...document.querySelectorAll("[data-moment]")];
const chapters = [
  { start: 0,     visit: 0.16, title: "Crystalfall",    detail: "A crystal descends toward the ice." },
  { start: 0.60,  visit: 2.60, title: "Bloom",          detail: "Ice petals unfold from the impact." },
  { start: 3.95,  visit: 5.35, title: "The lake wakes", detail: "A heartbeat sends flowers across the frozen surface." },
  { start: 5.85,  visit: 8.30, title: "Aurora",         detail: "The northern lights spread above the lake." },
  { start: 9.85,  visit: 11.4, title: "Return",         detail: "The petals dissolve into grains of light." },
];

async function fetchSceneBytes(path, onProgress) {
  const blockSize = 128 * 1024;
  const request = (index, signal) => {
    const begin = index * blockSize;
    return fetch(`${path}${path.includes("?") ? "&" : "?"}block=${index}`, {
      headers: { Range: `bytes=${begin}-${begin + blockSize - 1}` },
      signal,
    });
  };

  async function block(index) {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await request(index, AbortSignal.timeout(85000));
        if (response.status === 206) {
          const bytes = await response.arrayBuffer();
          return { bytes, range: response.headers.get("Content-Range") };
        }
        if (index === 0 && response.ok) return { full: response.body };
        throw new Error("Scene data request returned " + response.status);
      } catch (error) {
        if (attempt === 2) throw error;
      }
    }
  }

  const first = await block(0);
  if (first.full) return first.full;
  const declared = first.range?.match(/^bytes 0-([0-9]+)\/([0-9]+)$/);
  if (!declared || Number(declared[1]) + 1 !== first.bytes.byteLength) {
    throw new Error("The scene data range is invalid.");
  }
  const size = Number(declared[2]);
  const result = new Uint8Array(size);
  result.set(new Uint8Array(first.bytes));
  const count = Math.ceil(size / blockSize);
  let next = 1;
  let loaded = first.bytes.byteLength;
  async function download() {
    while (next < count) {
      const index = next++;
      const part = await block(index);
      const from = index * blockSize;
      const to = Math.min(size, from + blockSize);
      if (part.range !== `bytes ${from}-${to - 1}/${size}` || part.bytes.byteLength !== to - from) {
        throw new Error("A scene data block was incomplete.");
      }
      result.set(new Uint8Array(part.bytes), from);
      loaded += part.bytes.byteLength;
      onProgress?.(Math.floor(100 * loaded / size));
    }
  }
  await Promise.all(Array.from({ length: Math.min(12, count - 1) }, download));
  return new Blob([result]).stream();
}

async function unpack(stream, arrays) {
  const bytes = await new Response(stream.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  function halfToFloat(value) {
    const sign = value & 0x8000 ? -1 : 1;
    const exp = (value >> 10) & 31;
    const mantissa = value & 1023;
    return exp === 0 ? sign * mantissa * 2 ** -24 : sign * (1024 + mantissa) * 2 ** (exp - 25);
  }
  return Object.fromEntries(Object.entries(arrays).map(([name, [offset, length, wordSize]]) =>
    [name, wordSize === 2
      ? Float32Array.from(new Uint16Array(bytes, offset, length), halfToFloat)
      : new Float32Array(bytes.slice(offset, offset + length * 4))]));
}

async function loadScene() {
  const [manifest, compressed] = await Promise.all([
    fetch("./scene.json?v=explore"),
    fetchSceneBytes("./core.bin.gz?v=explore", (percent) => {
      status.textContent = `Loading live scene… ${percent}%`;
    }),
  ]);
  if (!manifest.ok) throw new Error("The scene files could not be loaded.");
  const scene = await manifest.json();
  return { scene, data: await unpack(compressed, scene.arrays) };
}

async function makeRenderer(gl, scene, data) {
  const shaders = scene.shaders;
  const vertex = gl.VERTEX_SHADER;
  const fragment = gl.FRAGMENT_SHADER;
  const empty = gl.createVertexArray();
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  const hdr = Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
  const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);

  function compile(type, name, source) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return { shader, name };
  }

  function program(vs, fs) {
    const handle = gl.createProgram();
    const v = compile(vertex, vs, shaders[vs]);
    const f = compile(fragment, fs, shaders[fs]);
    gl.attachShader(handle, v.shader);
    gl.attachShader(handle, f.shader);
    gl.linkProgram(handle);
    return { handle, v, f, uniforms: new Map() };
  }

  async function prepare(programs) {
    if (parallel) {
      while (programs.some(({ handle }) => !gl.getProgramParameter(handle, parallel.COMPLETION_STATUS_KHR))) {
        if (gl.isContextLost()) throw new Error("The graphics connection was interrupted.");
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
    }
    for (const p of programs) {
      const { handle, v, f, uniforms } = p;
      if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
        const details = [v, f].map(({ shader, name }) => name + ": " + gl.getShaderInfoLog(shader)).join("\n");
        throw new Error(details + "\n" + gl.getProgramInfoLog(handle));
      }
      gl.deleteShader(v.shader);
      gl.deleteShader(f.shader);
      for (let i = 0; i < gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS); i++) {
        const { name, type } = gl.getActiveUniform(handle, i);
        uniforms.set(name.replace(/\[0\]$/, ""), { at: gl.getUniformLocation(handle, name), type });
      }
    }
  }

  function set(p, name, value) {
    const u = p.uniforms.get(name);
    if (!u) return;
    switch (u.type) {
      case gl.FLOAT: gl.uniform1f(u.at, value); break;
      case gl.INT:
      case gl.SAMPLER_2D: gl.uniform1i(u.at, value); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(u.at, value); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(u.at, value); break;
      case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.at, false, value); break;
      default: throw new Error("Unexpected uniform " + name);
    }
  }

  function use(p, values) {
    gl.useProgram(p.handle);
    for (const [name, value] of Object.entries(values)) set(p, name, value);
  }

  function drawQuad() {
    gl.bindVertexArray(empty);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  function texture(unit, source) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, source);
  }

  function lookup(source, dynamic = false) {
    const width = Math.min(Math.ceil(source.length / 4), maxTexture, 1024);
    const height = Math.ceil(source.length / 4 / width);
    const bytes = new Float32Array(width * height * 4);
    bytes.set(source);
    const tex = gl.createTexture();
    texture(0, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, bytes);
    return {
      tex,
      update: dynamic ? (values, unit) => {
        bytes.set(values);
        texture(unit, tex);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, width, height, gl.RGBA, gl.FLOAT, bytes);
      } : undefined,
    };
  }

  function target(w, h) {
    const tex = gl.createTexture();
    texture(0, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, hdr ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA,
      hdr ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
    const fb = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error("The browser could not create the scene framebuffer.");
    }
    return { w, h, tex, fb };
  }

  function bindTarget(dst) {
    gl.bindFramebuffer(gl.FRAMEBUFFER, dst?.fb ?? null);
    gl.viewport(0, 0, dst?.w ?? canvas.width, dst?.h ?? canvas.height);
  }

  function geometry(p, source, fields, usage = gl.STATIC_DRAW) {
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    const stride = fields.reduce((size, [, n]) => size + n, 0);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, source, usage);
    let offset = 0;
    for (const [name, size] of fields) {
      const index = gl.getAttribLocation(p.handle, name);
      if (index >= 0) {
        gl.enableVertexAttribArray(index);
        gl.vertexAttribPointer(index, size, gl.FLOAT, false, stride * 4, offset * 4);
      }
      offset += size;
    }
    return { vao, buffer };
  }

  const world = program("QUAD", "WORLD");
  const gem = program("QUAD", "GEM");
  const ice = program("ICE_VS", "ICE_FS");
  const grain = program("GRAIN_VS", "GRAIN_FS");
  const frost = program("FROST_VS", "GRAIN_FS");
  const sprite = program("SPRITE_VS", "SPRITE_FS");
  const down = program("QUAD", "DOWN");
  const up = program("QUAD", "UP");
  const final = program("QUAD", "FINAL");
  await prepare([world, gem, ice, grain, frost, sprite, down, up, final]);

  const fieldCount = data.field.length / 8;
  const poseWidth = data.poses.length / scene.frames;
  const shardWidth = data.shards.length / scene.frames;
  const iceVertices = Math.max(...Array.from({ length: scene.parts }, (_, i) => data.parts[i * 4 + 1])) * 3;
  let grainCount = data.grains.length / 22;
  let frostCount = data.frost.length / 4;
  let grainGeometry = geometry(grain, data.grains, [["a", 4], ["b", 4], ["c", 4], ["e", 4], ["n1", 3], ["n2", 3]]);
  let frostGeometry = geometry(frost, data.frost, [["a", 4]]);
  const sprites = new Float32Array(4800 * 8);
  const spriteGeometry = geometry(sprite, sprites.byteLength, [["a", 4], ["b", 4]], gl.DYNAMIC_DRAW);
  const triangles = lookup(data.triangles);
  const parts = lookup(data.parts);
  const field = lookup(data.field);
  const poses = lookup(new Float32Array(poseWidth), true);
  const nearestFlowers = Math.min(fieldCount, 46);
  const orderCount = (nearestFlowers + 1) * scene.parts;
  const order = new Float32Array(orderCount * 4);
  const orderTex = lookup(order, true);
  const sorting = Array.from({ length: orderCount }, (_, i) => i);
  const depths = new Float64Array(orderCount);

  const uniformEntries = Object.entries(scene.uniforms);
  const frameWidth = uniformEntries.reduce((size, [, length]) => size + length, 0);
  const values = {};
  let targets = [];
  let color;
  let mip;
  let blur;
  let particleScale = 1;

  function resize() {
    const cssWidth = Math.max(1, canvas.clientWidth);
    const cssHeight = Math.max(1, canvas.clientHeight);
    const scale = Math.min(devicePixelRatio, 1.25, Math.sqrt(335000 / (cssWidth * cssHeight)),
      1056 / cssWidth, 810 / cssHeight);
    const width = Math.max(1, Math.round(cssWidth * scale));
    const height = Math.max(1, Math.round(cssHeight * scale));
    if (color && canvas.width === width && canvas.height === height) return;
    for (const item of targets) {
      gl.deleteFramebuffer(item.fb);
      gl.deleteTexture(item.tex);
    }
    canvas.width = width;
    canvas.height = height;
    particleScale = Math.max(0.41, height / 1920);
    color = target(width, height);
    mip = Array.from({ length: 6 }, (_, i) => target(Math.max(1, width >> (i + 1)), Math.max(1, height >> (i + 1))));
    blur = mip.slice(0, -1).map(({ w, h }) => target(w, h));
    targets = [color, ...mip, ...blur];
  }

  function drawIce(t, reflection) {
    const size = t > scene.beats[0] ? orderCount : scene.parts;
    const forward = values.CW_;
    const eye = values.EYE;
    for (let i = 0; i < size; i++) {
      const flower = Math.floor(i / scene.parts) - 1;
      const x = flower < 0 ? 0 : data.field[flower * 8];
      const z = flower < 0 ? 0 : data.field[flower * 8 + 1];
      const rootDepth = (x - eye[0]) * forward[0] - eye[1] * forward[1] + (z - eye[2]) * forward[2];
      const partDepth = (data.where[i * 3] - x) * forward[0] +
        data.where[i * 3 + 1] * forward[1] * (reflection ? -1 : 1) + (data.where[i * 3 + 2] - z) * forward[2];
      depths[i] = Math.round(rootDepth * 1000) * 100 + partDepth;
      sorting[i] = i;
    }
    const sorted = size === orderCount ? sorting : sorting.slice(0, size);
    sorted.sort((a, b) => depths[b] - depths[a]);
    sorted.forEach((id, index) => {
      order[index * 4] = Math.floor(id / scene.parts) - 1;
      order[index * 4 + 1] = id % scene.parts;
    });
    orderTex.update(order, 5);
    set(ice, "MIR", reflection);
    gl.drawArraysInstanced(gl.TRIANGLES, 0, iceVertices, size);
  }

  function drawGrains(t, mirror, dim) {
    use(grain, { ...values, RING: values.RA > 0.015 ? values.RING : -50, PL: data.body,
      gPose: 3, gField: 4, uPointScale: particleScale, uGain: grainCount > 6000 ? 3.2 : 15 });
    gl.bindVertexArray(grainGeometry.vao);
    for (const [mode, active] of [[0, t < 1.7], [1, t > 0.62]]) {
      if (!active) continue;
      set(grain, "MODE", mode);
      set(grain, "WGT", dim);
      for (const reflection of [0, mirror]) {
        set(grain, "MIR", reflection);
        gl.drawArrays(gl.POINTS, 0, grainCount);
      }
    }
    if (t > scene.beats[0] && t < scene.fieldEnd) {
      set(grain, "MODE", 2);
      set(grain, "uGain", 1.15);
      let base = 0;
      for (const [count, points, weight] of [[16, 6000, 96], [60, 1800, 260], [260, 510, 740]]) {
        const instances = Math.min(count, fieldCount - base);
        set(grain, "BASE", base);
        set(grain, "WGT", weight);
        for (const reflection of [0, mirror]) {
          set(grain, "MIR", reflection);
          gl.drawArraysInstanced(gl.POINTS, 0, points, instances);
        }
        base += instances;
      }
    }
  }

  const clamp = (x, a = 0, b = 1) => Math.max(a, Math.min(x, b));

  function drawSprites(frame, t) {
    const { EYE: eye, CW_: forward, CU: right, CV: up, TF: focal, ASP: aspect, SHY: shift } = values;
    const start = data.spriteOffsets[frame];
    const end = data.spriteOffsets[frame + 1];
    let used = 0;
    for (let i = start; i < end; i++) {
      const x = data.spriteWorld[i * 4] - eye[0];
      const y = data.spriteWorld[i * 4 + 1] - eye[1];
      const z = data.spriteWorld[i * 4 + 2] - eye[2];
      const depth = x * forward[0] + y * forward[1] + z * forward[2];
      if (depth <= 0.4) continue;
      const sx = ((x * right[0] + y * right[1] + z * right[2]) / (depth * focal * aspect) + 1) * 540;
      const sy = (1 - (x * up[0] + y * up[1] + z * up[2]) / (depth * focal) - shift) * 960;
      if (sx < -50 || sx > 1130 || sy < -50 || sy > 1970) continue;
      const row = i * 8;
      sprites[used++] = sx;
      sprites[used++] = sy;
      sprites[used++] = Math.min(data.sprites[row + 2] * data.spriteWorld[i * 4 + 3] / depth, 55);
      for (let channel = 3; channel < 8; channel++) sprites[used++] = data.sprites[row + channel];
    }
    const cycle = t * scene.fps / scene.frames;
    const angle = Math.PI * 2 * cycle;
    for (let i = 0; i < data.snow.length; i += 12) {
      const snow = data.snow;
      const height = (snow[i + 1] + 8 - 8 * cycle) % 8;
      const x = snow[i] + snow[i + 7] * Math.sin(snow[i + 9] * angle + snow[i + 4]) - eye[0];
      const y = height - eye[1];
      const z = snow[i + 2] + snow[i + 8] * Math.sin(snow[i + 10] * angle + snow[i + 5]) - eye[2];
      const depth = x * forward[0] + y * forward[1] + z * forward[2];
      if (depth <= 0.7) continue;
      const sx = ((x * right[0] + y * right[1] + z * right[2]) / (depth * focal * aspect) + 1) * 540;
      const sy = (1 - (x * up[0] + y * up[1] + z * up[2]) / (depth * focal) - shift) * 960;
      if (sx < -40 || sx > 1120 || sy < -40 || sy > 1960) continue;
      const size = snow[i + 3] * 5 / depth;
      const alpha = 0.63 * clamp((depth - 0.7) / 0.9) * clamp(size / 5, 0.1) ** 1.3 *
        clamp(height / 0.25) * clamp((8 - height) / 0.8) * (size > 16 ? clamp(1.5 - size / 60, 0.35) : 1);
      sprites[used++] = sx;
      sprites[used++] = sy;
      sprites[used++] = Math.min(size, 46);
      sprites[used++] = snow[i + 6] + snow[i + 11] * angle;
      sprites[used++] = 0.45;
      sprites[used++] = 0.75;
      sprites[used++] = 1;
      sprites[used++] = alpha;
    }
    use(sprite, { uPointScale: particleScale });
    gl.bindVertexArray(spriteGeometry.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, spriteGeometry.buffer);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, sprites, 0, used);
    gl.drawArrays(gl.POINTS, 0, used / 8);
  }

  function finish() {
    gl.disable(gl.BLEND);
    let source = color.tex;
    use(down, { S: 0 });
    for (const item of mip) {
      bindTarget(item);
      texture(0, source);
      drawQuad();
      source = item.tex;
    }
    use(up, { S: 0, B: 1, K: 0.62 });
    for (let i = blur.length - 1; i >= 0; i--) {
      bindTarget(blur[i]);
      texture(0, source);
      texture(1, mip[i].tex);
      drawQuad();
      source = blur[i].tex;
    }
    bindTarget(null);
    use(final, { S: 0, B: 1 });
    texture(0, color.tex);
    texture(1, source);
    drawQuad();
  }

  function applyCamera(camera) {
    const { yaw, pitch, zoom } = camera;
    if (yaw === 0 && pitch === 0 && zoom === 1) return;
    const eye = values.EYE;
    const forward = values.CW_;
    const distance = -eye[2] / forward[2];
    const target = [eye[0] + distance * forward[0], eye[1] + distance * forward[1], 0];
    const azimuth = Math.atan2(-forward[0], -forward[2]) + yaw;
    const elevation = clamp(Math.asin(-forward[1]) + pitch, 0.085, 1.35);
    const cos = Math.cos(elevation);
    const direction = [Math.sin(azimuth) * cos, Math.sin(elevation), Math.cos(azimuth) * cos];
    values.EYE = target.map((point, axis) => point + direction[axis] * distance * zoom);
    values.CW_ = direction.map((axis) => -axis);
    values.CU = [Math.cos(azimuth), 0, -Math.sin(azimuth)];
    values.CV = [-Math.sin(azimuth) * Math.sin(elevation), cos, -Math.cos(azimuth) * Math.sin(elevation)];
  }

  function iceLocation(px, py) {
    const { EYE, CW_, CU, CV, SHY, ASP, TF } = values;
    const ray = CW_.map((item, axis) => item + CU[axis] * px * ASP * TF + CV[axis] * (py - SHY) * TF);
    if (ray[1] >= -0.02) return null;
    const amount = (-0.02 - EYE[1]) / ray[1];
    if (amount > 55) return null;
    return [EYE[0] + ray[0] * amount, EYE[2] + ray[2] * amount];
  }

  function render(frame, camera, touch) {
    resize();
    const t = frame / scene.fps;
    let offset = frame * frameWidth;
    for (const [name, length] of uniformEntries) {
      values[name] = length === 1 ? data.frames[offset] : data.frames.subarray(offset, offset + length);
      offset += length;
    }
    values.ASP = canvas.clientWidth / Math.max(1, canvas.clientHeight);
    applyCamera(camera);
    const mirror = scene.mirrors[frame];
    poses.update(data.poses.subarray(frame * poseWidth, (frame + 1) * poseWidth), 3);
    texture(4, field.tex);
    bindTarget(color);
    gl.disable(gl.BLEND);
    use(world, { ...values, uTouch: touch });
    drawQuad();

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    if (t < 1.8 || t > scene.solid - 0.1) {
      use(gem, { ...values, HI: 1, MK: 0.30, SA: t < 6 ? 1 - ramp(1.15, 1.75, t) : -1,
        PL: data.body, uBounces: 4, uSamples: 2, SH: data.shards.subarray(frame * shardWidth, (frame + 1) * shardWidth) });
      drawQuad();
    }

    gl.blendFunc(gl.ONE, gl.ONE);
    use(frost, { ...values, uPointScale: particleScale, uGain: frostCount === data.frost.length / 4 ? 8 : 2.1 });
    gl.bindVertexArray(frostGeometry.vao);
    gl.drawArrays(gl.POINTS, 0, frostCount);

    if (t > 0.7 && t < 13.2) {
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      use(ice, { ...values, FIRST: 0, TFREE: scene.tFree, gTriangles: 2, gPose: 3, gField: 4, gOrder: 5, gParts: 6 });
      texture(2, triangles.tex);
      texture(6, parts.tex);
      gl.bindVertexArray(empty);
      drawIce(t, mirror * 1.15);
      drawIce(t, 0);
    }

    gl.blendFunc(gl.ONE, gl.ONE);
    drawGrains(t, mirror, scene.dim[frame]);
    drawSprites(frame, t);
    finish();
  }

  function ramp(a, b, x) {
    const u = clamp((x - a) / (b - a));
    return u * u * (3 - 2 * u);
  }

  function setDetails(details) {
    for (const old of [grainGeometry, frostGeometry]) {
      gl.deleteBuffer(old.buffer);
      gl.deleteVertexArray(old.vao);
    }
    grainGeometry = geometry(grain, details.grains,
      [["a", 4], ["b", 4], ["c", 4], ["e", 4], ["n1", 3], ["n2", 3]]);
    frostGeometry = geometry(frost, details.frost, [["a", 4]]);
    grainCount = details.grains.length / 22;
    frostCount = details.frost.length / 4;
  }
  return { render, setDetails, iceLocation };
}

const toggleFullscreen = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch (error) {
    console.warn("Fullscreen is unavailable.", error);
  }
};
if (document.fullscreenEnabled && document.documentElement.requestFullscreen) {
  fullscreen.addEventListener("click", toggleFullscreen);
  document.addEventListener("fullscreenchange", () => {
    fullscreen.setAttribute("aria-label", document.fullscreenElement ? "Exit fullscreen" : "Enter fullscreen");
  });
} else {
  fullscreen.hidden = true;
}

async function start() {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "high-performance" });
  if (!gl) throw new Error("This animation needs a browser with WebGL 2 enabled.");
  const { scene, data } = await loadScene();
  status.textContent = "Preparing the live graphics…";
  const { render, setDetails, iceLocation } = await makeRenderer(gl, scene, data);
  const duration = scene.frames / scene.fps;
  const controls = document.querySelector("fieldset");
  const zoomTools = document.querySelector("#zoom-tools");
  const hint = document.querySelector("#gesture-hint");
  const camera = { yaw: 0, pitch: 0, zoom: 1 };
  const noTouch = [0, 0, -1];
  const touch = [...noTouch];
  const touchedFor = 2.8;
  let position = 0;
  let started = 0;
  let touchStarted = -Infinity;
  let playing = false;
  let exploring = false;
  let request = 0;
  let lastFrame = -1;
  let lastMoment = -1;
  let lost = false;
  let pointer = null;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  function updateMoment() {
    const current = chapters.findLastIndex((chapter) => position >= chapter.start);
    if (current === lastMoment) return;
    lastMoment = current;
    const chapter = chapters[current];
    document.querySelector("#moment-kicker").textContent = exploring ? "EXPLORE THE LAKE" : "THE LOOP";
    document.querySelector("#moment-title").textContent = chapter.title;
    document.querySelector("#moment-detail").textContent = chapter.detail;
    chapterButtons.forEach((button, index) => {
      if (index === current) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    });
  }

  function display(now, force = false) {
    if (lost) return;
    const frame = Math.min(scene.frames - 1, Math.floor(position * scene.fps));
    const age = Math.max(0, now - touchStarted) / 1000;
    const ripple = age < touchedFor;
    if (frame !== lastFrame || ripple || touch[2] >= 0 || force) {
      touch[2] = ripple ? age : -1;
      render(frame, camera, touch[2] >= 0 ? touch : noTouch);
      lastFrame = frame;
    }
    seek.value = position;
    time.textContent = position.toFixed(1) + " s";
    updateMoment();
  }

  function requestTick() {
    if (!request && !lost) request = requestAnimationFrame(tick);
  }

  function tick(now) {
    request = 0;
    if (lost) return;
    if (playing) position = (Math.max(0, now - started) / 1000) % duration;
    display(now);
    if (playing || touch[2] >= 0) requestTick();
  }

  function setPlaying(value) {
    playing = value;
    playback.textContent = playing ? "Pause" : "Play";
    if (playing) {
      started = performance.now() - position * 1000;
      requestTick();
    }
  }

  function goTo(value) {
    position = clamp(value, 0, duration);
    const now = performance.now();
    started = now - position * 1000;
    display(now, true);
  }

  function resetCamera() {
    camera.yaw = 0;
    camera.pitch = 0;
    camera.zoom = 1;
  }

  function setExplore(value) {
    exploring = value;
    explore.setAttribute("aria-pressed", String(exploring));
    explore.textContent = exploring ? "Resume loop" : "Explore lake";
    overview.hidden = !exploring;
    zoomTools.hidden = !exploring;
    lastMoment = -1;
    updateMoment();
  }

  function enterExplore(jump = false) {
    if (!exploring) {
      setPlaying(false);
      setExplore(true);
      if (jump && (position < 1.3 || position > 10)) goTo(chapters[3].visit);
    }
  }

  function resumeLoop() {
    resetCamera();
    setExplore(false);
    display(performance.now(), true);
    setPlaying(true);
  }

  function moveCamera(dx, dy) {
    enterExplore();
    camera.yaw -= dx;
    camera.pitch = clamp(camera.pitch + dy, -0.8, 0.7);
    display(performance.now(), true);
  }

  function zoomBy(factor) {
    enterExplore();
    camera.zoom = clamp(camera.zoom * factor, 0.62, 1.55);
    display(performance.now(), true);
  }

  function rippleAt(event) {
    const rect = canvas.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width * 2 - 1;
    const y = 1 - (event.clientY - rect.top) / rect.height * 2;
    const location = iceLocation(x, y);
    if (!location) return;
    [touch[0], touch[1]] = location;
    touchStarted = performance.now();
    requestTick();
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointer) return;
    canvas.setPointerCapture(event.pointerId);
    pointer = { id: event.pointerId, x: event.clientX, y: event.clientY, dragged: false };
  });
  canvas.addEventListener("pointermove", (event) => {
    if (pointer?.id !== event.pointerId) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    if (!pointer.dragged && Math.hypot(dx, dy) < 5) return;
    pointer.dragged = true;
    canvas.dataset.dragging = "true";
    pointer.x = event.clientX;
    pointer.y = event.clientY;
    moveCamera(dx * 0.006, dy * 0.004);
  });
  canvas.addEventListener("pointerup", (event) => {
    if (pointer?.id !== event.pointerId) return;
    if (!pointer.dragged) rippleAt(event);
    pointer = null;
    delete canvas.dataset.dragging;
  });
  canvas.addEventListener("lostpointercapture", () => {
    pointer = null;
    delete canvas.dataset.dragging;
  });
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoomBy(Math.exp(clamp(event.deltaY, -140, 140) * 0.0025));
  }, { passive: false });
  canvas.addEventListener("keydown", (event) => {
    const direction = { ArrowLeft: [-0.12, 0], ArrowRight: [0.12, 0], ArrowUp: [0, 0.10], ArrowDown: [0, -0.10] }[event.key];
    if (direction) {
      event.preventDefault();
      moveCamera(...direction);
    } else if (event.key === "+" || event.key === "-") {
      event.preventDefault();
      zoomBy(event.key === "+" ? 0.86 : 1.16);
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key === "Escape" && exploring) {
      resetCamera();
      display(performance.now(), true);
    } else if (event.key.toLowerCase() === "f" && !fullscreen.hidden) {
      toggleFullscreen();
    } else if (event.code === "Space" && !event.target.closest?.("button, input, a")) {
      event.preventDefault();
      if (playing) setPlaying(false);
      else resumeLoop();
    }
  });

  seek.max = duration;
  seek.addEventListener("input", () => goTo(Number(seek.value)));
  playback.addEventListener("click", () => playing ? setPlaying(false) : resumeLoop());
  restart.addEventListener("click", () => {
    goTo(0);
    resumeLoop();
  });
  explore.addEventListener("click", () => exploring ? resumeLoop() : enterExplore(true));
  overview.addEventListener("click", () => {
    resetCamera();
    display(performance.now(), true);
  });
  document.querySelector("#zoom-in").addEventListener("click", () => zoomBy(0.82));
  document.querySelector("#zoom-out").addEventListener("click", () => zoomBy(1.22));
  chapterButtons.forEach((button, index) => button.addEventListener("click", () => {
    enterExplore();
    resetCamera();
    goTo(chapters[index].visit);
  }));

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    lost = true;
    setPlaying(false);
    controls.disabled = true;
    explore.disabled = true;
    overview.disabled = true;
    zoomTools.hidden = true;
    status.hidden = false;
    status.textContent = "The graphics connection was interrupted. Reload this page to restart.";
  });
  canvas.addEventListener("webglcontextrestored", () => location.reload());
  new ResizeObserver(() => display(performance.now(), true)).observe(canvas);
  reducedMotion.addEventListener("change", (event) => {
    if (event.matches) setPlaying(false);
  });

  if (matchMedia("(pointer: coarse)").matches) {
    hint.textContent = "Drag to orbit · Tap the ice to ripple · Explore to zoom";
  }
  display(performance.now(), true);
  canvas.dataset.rendering = "ready";
  controls.disabled = false;
  explore.disabled = false;
  status.hidden = true;
  setPlaying(!reducedMotion.matches);

  fetchSceneBytes("./detail.bin.gz?v=explore")
    .then((stream) => unpack(stream, scene.detail))
    .then((details) => {
      if (lost) return;
      setDetails(details);
      display(performance.now(), true);
    })
    .catch((error) => console.warn("The optional high-density particles could not be loaded.", error));
}

start().catch((error) => {
  console.error(error);
  status.textContent = error.message.startsWith("This animation") ? error.message :
    "The live scene could not start. Reload to try again.";
  canvas.dataset.rendering = "error";
});
