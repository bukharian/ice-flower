const canvas = document.querySelector("canvas");
const status = document.querySelector("#status");
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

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

  function decode([offset, length, wordSize, columns, codec]) {
    const Word = wordSize === 2 ? Uint16Array : Uint32Array;
    if (codec === "raw") return new Word(bytes.slice(offset, offset + length * wordSize));
    const packed = new Uint8Array(bytes, offset, length * wordSize);
    const words = new Word(length);
    const rows = length / columns;
    for (let col = 0; col < columns; col++) {
      const first = col * wordSize * rows;
      let previous = 0;
      for (let row = 0; row < rows; row++) {
        let value = packed[first + row] | packed[first + rows + row] << 8;
        if (wordSize === 4) value |= packed[first + 2 * rows + row] << 16 | packed[first + 3 * rows + row] << 24;
        if (codec === "delta" && row) value = previous + ((value >>> 1) ^ -(value & 1));
        const index = row * columns + col;
        words[index] = value;
        previous = words[index];
      }
    }
    return words;
  }

  return Object.fromEntries(Object.entries(arrays).map(([name, spec]) => {
    const words = decode(spec);
    return [name, spec[2] === 2 ? Float32Array.from(words, halfToFloat) : new Float32Array(words.buffer)];
  }));
}

async function fetchStartupParts(files) {
  const size = files.reduce((sum, [, length]) => sum + length, 0);
  let loaded = 0;
  const parts = await Promise.all(files.map(async ([url, length]) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(85000), cache: attempt ? "reload" : "default" });
        if (!response.ok) throw new Error(`Could not load scene part (${response.status}).`);
        const bytes = await response.arrayBuffer();
        if (bytes.byteLength !== length) throw new Error("A scene part was incomplete.");
        loaded += length;
        status.textContent = `Loading scene… ${Math.floor(100 * loaded / size)}%`;
        return bytes;
      } catch (error) {
        if (attempt === 1) throw error;
      }
    }
  }));
  status.textContent = "Preparing graphics…";
  return new Blob(parts).stream();
}

async function loadScene(gl) {
  const response = await fetch("./scene.json?v=startup");
  if (!response.ok) throw new Error("The scene files could not be loaded.");
  const scene = await response.json();
  const [data, programs] = await Promise.all([
    fetchStartupParts(scene.startup).then((stream) => unpack(stream, scene.arrays)),
    preparePrograms(gl, scene.shaders),
  ]);
  return { scene, data, programs };
}

async function preparePrograms(gl, shaders) {
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  const compiled = new Map();
  function compile(type, name) {
    if (compiled.has(name)) return compiled.get(name);
    const shader = gl.createShader(type);
    gl.shaderSource(shader, shaders[name]);
    gl.compileShader(shader);
    const result = { shader, name };
    compiled.set(name, result);
    return result;
  }

  const definitions = {
    world: ["QUAD", "WORLD"], gem: ["QUAD", "GEM"], ice: ["ICE_VS", "ICE_FS"],
    grain: ["GRAIN_VS", "GRAIN_FS"], frost: ["FROST_VS", "GRAIN_FS"], sprite: ["SPRITE_VS", "SPRITE_FS"],
    down: ["QUAD", "DOWN"], up: ["QUAD", "UP"], final: ["QUAD", "FINAL"], antialias: ["QUAD", "ANTIALIAS"],
  };
  const programs = Object.fromEntries(Object.entries(definitions).map(([name, [vs, fs]]) => {
    const handle = gl.createProgram();
    const v = compile(gl.VERTEX_SHADER, vs);
    const f = compile(gl.FRAGMENT_SHADER, fs);
    gl.attachShader(handle, v.shader);
    gl.attachShader(handle, f.shader);
    gl.linkProgram(handle);
    return [name, { handle, v, f, uniforms: new Map() }];
  }));

  const linked = Object.values(programs);
  if (parallel) {
    while (linked.some(({ handle }) => !gl.getProgramParameter(handle, parallel.COMPLETION_STATUS_KHR))) {
      if (gl.isContextLost()) throw new Error("The graphics connection was interrupted.");
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  for (const { handle, v, f, uniforms } of linked) {
    if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
      const details = [v, f].map(({ shader, name }) => name + ": " + gl.getShaderInfoLog(shader)).join("\n");
      throw new Error(details + "\n" + gl.getProgramInfoLog(handle));
    }
    for (let i = 0; i < gl.getProgramParameter(handle, gl.ACTIVE_UNIFORMS); i++) {
      const { name, type } = gl.getActiveUniform(handle, i);
      uniforms.set(name.replace(/\[0\]$/, ""), { at: gl.getUniformLocation(handle, name), type });
    }
  }
  for (const { shader } of compiled.values()) gl.deleteShader(shader);
  return programs;
}

function makeRenderer(gl, scene, data, programs) {
  const { world, gem, ice, grain, frost, sprite, down, up, final, antialias } = programs;
  const empty = gl.createVertexArray();
  const hdr = Boolean(gl.getExtension("EXT_color_buffer_float") || gl.getExtension("EXT_color_buffer_half_float"));
  const maxTexture = gl.getParameter(gl.MAX_TEXTURE_SIZE);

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

  function target(w, h, floatingPoint = hdr) {
    const tex = gl.createTexture();
    texture(0, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, floatingPoint ? gl.RGBA16F : gl.RGBA8, w, h, 0, gl.RGBA,
      floatingPoint ? gl.HALF_FLOAT : gl.UNSIGNED_BYTE, null);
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
  let graded;
  let mip;
  let blur;
  let particleScale = 1;
  const renderBudgets = [1500000, 970000, 680000, 465000, 335000];
  let quality = 0;

  function resize() {
    const cssWidth = Math.max(1, canvas.clientWidth);
    const cssHeight = Math.max(1, canvas.clientHeight);
    const scale = Math.min(devicePixelRatio, 1.5, Math.sqrt(renderBudgets[quality] / (cssWidth * cssHeight)),
      1920 / cssWidth, 1450 / cssHeight);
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
    graded = target(width, height, false);
    mip = Array.from({ length: 6 }, (_, i) => target(Math.max(1, width >> (i + 1)), Math.max(1, height >> (i + 1))));
    blur = mip.slice(0, -1).map(({ w, h }) => target(w, h));
    targets = [color, graded, ...mip, ...blur];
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
    bindTarget(graded);
    use(final, { S: 0, B: 1 });
    texture(0, color.tex);
    texture(1, source);
    drawQuad();

    bindTarget(null);
    use(antialias, { S: 0 });
    texture(0, graded.tex);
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
        PL: data.body, uBounces: quality === 0 ? 6 : 4, uSamples: quality === 0 ? 4 : 2,
        uBudSteps: quality === 0 ? 48 : 32, SH: data.shards.subarray(frame * shardWidth, (frame + 1) * shardWidth) });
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
  function changeQuality(step) {
    const next = clamp(quality + step, 0, renderBudgets.length - 1);
    if (next === quality) return false;
    quality = next;
    return true;
  }

  return { render, setDetails, iceLocation, changeQuality };
}

async function toggleFullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else if (document.fullscreenEnabled) await document.documentElement.requestFullscreen();
  } catch (error) {
    console.warn("Fullscreen is unavailable.", error);
  }
}

async function start() {
  const gl = canvas.getContext("webgl2", { alpha: false, antialias: false, depth: false, powerPreference: "high-performance" });
  if (!gl) throw new Error("This animation needs a browser with WebGL 2 enabled.");
  const { scene, data, programs } = await loadScene(gl);
  const { render, setDetails, iceLocation, changeQuality } = makeRenderer(gl, scene, data, programs);
  const duration = scene.frames / scene.fps;
  const camera = { yaw: 0, pitch: 0, zoom: 1 };
  const destination = { ...camera };
  const pointers = new Map();
  const touch = [0, 0, -1];
  const still = 2.6;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  let position = reducedMotion.matches ? still : 0;
  let started = 0;
  let touchStarted = -Infinity;
  let lastTime = 0;
  let lastFrame = -1;
  let request = 0;
  let playing = false;
  let lost = false;
  let forceRender = true;
  let frameTime = 17;
  let sampleCount = 0;
  let pinchSize = 0;

  function requestTick() {
    if (!request && !lost) request = requestAnimationFrame(tick);
  }

  function invalidate() {
    forceRender = true;
    requestTick();
  }

  function tick(now) {
    request = 0;
    if (lost) return;
    const dt = lastTime ? Math.max(1, now - lastTime) : 16;
    lastTime = now;
    if (playing) {
      position = (Math.max(0, now - started) / 1000) % duration;
      frameTime += (Math.min(dt, 140) - frameTime) * .075;
      if (++sampleCount >= 50) {
        if (frameTime > 38) forceRender = changeQuality(1) || forceRender;
        else if (frameTime < 19 && sampleCount >= 150) forceRender = changeQuality(-1) || forceRender;
        sampleCount = frameTime > 38 || sampleCount >= 150 ? 0 : sampleCount;
      }
    }

    let moving = false;
    const easing = reducedMotion.matches ? 1 : 1 - Math.exp(-Math.min(dt, 65) / 48);
    for (const key of ["yaw", "pitch", "zoom"]) {
      const delta = destination[key] - camera[key];
      if (delta === 0) continue;
      camera[key] = Math.abs(delta) < .0005 ? destination[key] : camera[key] + delta * easing;
      moving = true;
    }

    const frame = Math.min(scene.frames - 1, Math.floor(position * scene.fps));
    const age = Math.max(0, now - touchStarted) / 1000;
    const ripple = age < 2.8;
    if (forceRender || frame !== lastFrame || moving || ripple || touch[2] >= 0) {
      touch[2] = ripple ? age : -1;
      render(frame, camera, touch);
      lastFrame = frame;
      forceRender = false;
    }
    if (playing || moving || ripple) requestTick();
  }

  function setPlaying(value) {
    playing = value;
    if (playing) {
      started = performance.now() - position * 1000;
      lastTime = 0;
      frameTime = 17;
      sampleCount = 0;
      requestTick();
    }
  }

  function resetCamera() {
    Object.assign(destination, { yaw: 0, pitch: 0, zoom: 1 });
    requestTick();
  }

  function orbit(dx, dy) {
    destination.yaw -= dx;
    destination.pitch = clamp(destination.pitch + dy, -.8, .7);
    requestTick();
  }

  function zoom(factor) {
    destination.zoom = clamp(destination.zoom * factor, .62, 1.55);
    requestTick();
  }

  function rippleAt(x, y) {
    const rect = canvas.getBoundingClientRect();
    const location = iceLocation((x - rect.left) / rect.width * 2 - 1, 1 - (y - rect.top) / rect.height * 2);
    if (!location) return;
    [touch[0], touch[1]] = location;
    touchStarted = performance.now();
    requestTick();
  }

  function distanceBetweenPointers() {
    const [a, b] = pointers.values();
    return Math.hypot(a.x - b.x, a.y - b.y);
  }

  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointers.size >= 2) return;
    canvas.setPointerCapture(event.pointerId);
    pointers.set(event.pointerId, { x: event.clientX, y: event.clientY, dragged: false });
    if (pointers.size === 2) {
      for (const pointer of pointers.values()) pointer.dragged = true;
      pinchSize = distanceBetweenPointers();
    }
  });
  canvas.addEventListener("pointermove", (event) => {
    const pointer = pointers.get(event.pointerId);
    if (!pointer) return;
    const dx = event.clientX - pointer.x;
    const dy = event.clientY - pointer.y;
    if (pointers.size === 1 && !pointer.dragged && Math.hypot(dx, dy) < 5) return;
    Object.assign(pointer, { x: event.clientX, y: event.clientY, dragged: true });
    canvas.dataset.dragging = "true";
    if (pointers.size === 2) {
      const current = distanceBetweenPointers();
      if (current > 4 && pinchSize > 4) zoom(pinchSize / current);
      pinchSize = current;
    } else {
      orbit(dx * .005, dy * .0035);
    }
  });
  canvas.addEventListener("pointerup", (event) => {
    const pointer = pointers.get(event.pointerId);
    if (pointer && !pointer.dragged) rippleAt(event.clientX, event.clientY);
    pointers.delete(event.pointerId);
    if (!pointers.size) delete canvas.dataset.dragging;
  });
  canvas.addEventListener("lostpointercapture", (event) => {
    pointers.delete(event.pointerId);
    if (!pointers.size) delete canvas.dataset.dragging;
  });
  canvas.addEventListener("dblclick", resetCamera);
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoom(Math.exp(clamp(event.deltaY, -120, 120) * .0019));
  }, { passive: false });

  document.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const direction = { ArrowLeft: [-.12, 0], ArrowRight: [.12, 0], ArrowUp: [0, .10], ArrowDown: [0, -.10] }[event.key];
    if (direction) {
      event.preventDefault();
      orbit(...direction);
    } else if (event.key === "+" || event.key === "=" || event.key === "-") {
      event.preventDefault();
      zoom(event.key === "-" ? 1.14 : .88);
    } else if (!event.repeat) {
      if (event.code === "Space") {
        event.preventDefault();
        setPlaying(!playing);
      } else if (event.key === "Escape") {
        resetCamera();
      } else if (event.key.toLowerCase() === "r") {
        resetCamera();
        position = 0;
        started = performance.now();
        invalidate();
      } else if (event.key.toLowerCase() === "f") {
        toggleFullscreen();
      }
    }
  });

  canvas.addEventListener("webglcontextlost", (event) => {
    event.preventDefault();
    lost = true;
    setPlaying(false);
    status.hidden = false;
    status.textContent = "Graphics interrupted. Reload to restart.";
  });
  canvas.addEventListener("webglcontextrestored", () => location.reload());
  new ResizeObserver(invalidate).observe(canvas);
  reducedMotion.addEventListener("change", ({ matches }) => {
    if (matches) setPlaying(false);
  });

  render(Math.floor(position * scene.fps), camera, touch);
  canvas.dataset.rendering = "ready";
  status.hidden = true;
  setPlaying(!reducedMotion.matches);

  fetchSceneBytes("./detail-packed.bin.gz")
    .then((stream) => unpack(stream, scene.detail))
    .then((details) => {
      if (lost) return;
      setDetails(details);
      invalidate();
    })
    .catch((error) => console.warn("The optional high-density particles could not be loaded.", error));
}

start().catch((error) => {
  console.error(error);
  status.textContent = error.message.startsWith("This animation") ? error.message :
    "The scene could not start. Reload to try again.";
  canvas.dataset.rendering = "error";
});
