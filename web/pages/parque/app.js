import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { UnrealBloomPass } from "three/addons/postprocessing/UnrealBloomPass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";

// ============================================================
// Ajustes visuais calibrados na referência SCADA Holográfica
// ============================================================
const CONFIG = {
  glbUrl: "/page-assets/parque/parque_industrial.glb",
  backgroundColor: 0x09111b,
  cameraFov: 32,          // FOV fechado dá o visual isométrico/arquitetônico da referência
  edgeAngleDeg: 18,       // arestas arquitetônicas limpas
  lerpSpeed: 8.5,         // transição suave azul <-> amarelo

  // Bloom discreto no azul e marcante no amarelo selecionado
  bloomThreshold: 0.72,
  bloomStrength: 0.28,
  bloomRadius: 0.26,

  // Padrão: vidro azul-ciano translúcido + Fresnel suave + arestas nítidas
  idle: {
    fillColor: new THREE.Color(0.09, 0.42, 0.76),
    fresnelColor: new THREE.Color(0.28, 0.85, 1.35),
    fillOpacity: 0.16,
    fresnelOpacity: 0.22,
    fresnelPower: 2.3,
    edgeColor: new THREE.Color(0.34, 0.96, 1.55),
    edgeOpacity: 0.88,
  },

  // Selecionado: vidro âmbar translúcido + arestas amarelo neon com bloom maior
  selected: {
    fillColor: new THREE.Color(0.58, 0.40, 0.04),
    fresnelColor: new THREE.Color(1.65, 1.22, 0.14),
    fillOpacity: 0.22,
    fresnelOpacity: 0.30,
    fresnelPower: 2.0,
    edgeColor: new THREE.Color(2.40, 1.82, 0.22),
    edgeOpacity: 1.0,
  },
};

// Shader de vidro holográfico translúcido com Fresnel e leitura de topo/telhado
const HOLO_VERT = /* glsl */ `
  varying vec3 vNormalView;
  varying vec3 vNormalWorld;
  varying vec3 vViewPos;

  void main() {
    vec4 mvPos = modelViewMatrix * vec4(position, 1.0);
    vNormalView = normalMatrix * normal;
    vNormalWorld = mat3(modelMatrix) * normal;
    vViewPos = -mvPos.xyz;
    gl_Position = projectionMatrix * mvPos;
  }
`;

const HOLO_FRAG = /* glsl */ `
  uniform vec3 uFillColor;
  uniform vec3 uFresnelColor;
  uniform float uFillOpacity;
  uniform float uFresnelOpacity;
  uniform float uFresnelPower;
  uniform float uGlassMult;

  varying vec3 vNormalView;
  varying vec3 vNormalWorld;
  varying vec3 vViewPos;

  void main() {
    float nLen = length(vNormalView);
    vec3 nView = nLen > 0.0001 ? (vNormalView / nLen) : vec3(0.0, 1.0, 0.0);

    float nwLen = length(vNormalWorld);
    vec3 nWorld = nwLen > 0.0001 ? (vNormalWorld / nwLen) : vec3(0.0, 1.0, 0.0);

    float vLen = length(vViewPos);
    vec3 viewDir = vLen > 0.0001 ? (vViewPos / vLen) : vec3(0.0, 0.0, 1.0);

    float ndv = abs(dot(nView, viewDir));
    float fresnel = pow(1.0 - clamp(ndv, 0.0, 1.0), uFresnelPower);

    float roofShade = 0.78 + 0.34 * abs(nWorld.y);

    vec3 color = uFillColor * roofShade + uFresnelColor * fresnel * 0.65;
    float alpha = (uFillOpacity * roofShade + uFresnelOpacity * fresnel) * uGlassMult;

    gl_FragColor = vec4(color, clamp(alpha, 0.0, 0.85));
  }
`;

// Grade de piso procedural com leve brilho central e fade circular nas bordas
const GRID_VERT = /* glsl */ `
  varying vec2 vWorldXZ;
  void main() {
    vec4 wp = modelMatrix * vec4(position, 1.0);
    vWorldXZ = wp.xz;
    gl_Position = projectionMatrix * viewMatrix * wp;
  }
`;

const GRID_FRAG = /* glsl */ `
  uniform vec2 uCenter;
  uniform float uStep;
  uniform float uRadius;
  uniform vec3 uMinorColor;
  uniform vec3 uMajorColor;

  varying vec2 vWorldXZ;

  float gridFactor(vec2 coord, float stepSize) {
    vec2 p = coord / stepSize;
    vec2 grid = abs(fract(p - 0.5) - 0.5) / max(fwidth(p), vec2(0.0001));
    float line = min(grid.x, grid.y);
    return 1.0 - min(line, 1.0);
  }

  void main() {
    vec2 rel = vWorldXZ - uCenter;
    float dist = length(rel);
    float fade = 1.0 - smoothstep(uRadius * 0.25, uRadius, dist);
    if (fade <= 0.002) discard;

    float minor = gridFactor(rel, uStep);
    float major = gridFactor(rel, uStep * 4.0);
    float lineAlpha = max(minor * 0.25, major * 0.48) * fade;

    float centerGlow = exp(-pow(dist / (uRadius * 0.42), 2.0)) * 0.18 * fade;
    vec3 gridCol = mix(uMinorColor, uMajorColor, major);
    vec3 glowCol = vec3(0.04, 0.14, 0.26);

    vec3 col = mix(glowCol, gridCol, clamp(lineAlpha * 2.4, 0.0, 1.0));
    float alpha = max(lineAlpha, centerGlow);
    if (alpha <= 0.003) discard;

    gl_FragColor = vec4(col, alpha);
  }
`;

// --- DOM ---
const viewport = document.getElementById("viewport");
const canvas = document.getElementById("scene-canvas");
const loadingOverlay = document.getElementById("loading-overlay");
const loadingTitle = document.getElementById("loading-title");
const progressBar = document.getElementById("progress-bar");

const wsPill = document.getElementById("ws-pill");
const wsPillText = document.getElementById("ws-pill-text");
const liveClock = document.getElementById("live-clock");

const systemTree = document.getElementById("system-tree");
const fltGrid = document.getElementById("flt-grid");
const fltXray = document.getElementById("flt-xray");
const fltCallout = document.getElementById("flt-callout");

const btn3d = document.getElementById("btn-3d");
const btn2d = document.getElementById("btn-2d");
const btnRotate = document.getElementById("btn-rotate");
const btnReset = document.getElementById("btn-reset");

const calloutCard = document.getElementById("callout-card");
const calloutTitle = document.getElementById("callout-title");
const calloutLine = document.getElementById("callout-line");
const calloutAnchor = document.getElementById("callout-anchor");
const calloutSvg = document.getElementById("callout-svg");

// --- Relógio ao vivo ---
const MESES = [
  "JANEIRO", "FEVEREIRO", "MARÇO", "ABRIL", "MAIO", "JUNHO",
  "JULHO", "AGOSTO", "SETEMBRO", "OUTUBRO", "NOVEMBRO", "DEZEMBRO",
];

function updateClock() {
  const now = new Date();
  const dia = String(now.getDate()).padStart(2, "0");
  const mes = MESES[now.getMonth()];
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  liveClock.textContent = `${dia} DE ${mes} • ${hh}:${mm}`;
}
updateClock();
setInterval(updateClock, 15000);

// --- Abas da barra superior ---
document.querySelectorAll(".nav-tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".nav-tab").forEach((t) => t.classList.remove("active"));
    tab.classList.add("active");
  });
});

// --- WebSocket (auth.js) ---
document.addEventListener("DOMContentLoaded", () => {
  if (!window.interactAuth) return;
  window.interactAuth.connectWS("/ws/ping", null, (st) => {
    const isOnline = st === "online";
    wsPill.className = `sys-pill ${isOnline ? "online" : "offline"}`;
    wsPillText.textContent = isOnline ? "SISTEMA ONLINE" : "SISTEMA OFFLINE";
  });
});

// --- Cena, câmera e renderizador ---
const scene = new THREE.Scene();
scene.background = new THREE.Color(CONFIG.backgroundColor);

const camera = new THREE.PerspectiveCamera(CONFIG.cameraFov, 1, 0.1, 3000);
camera.position.set(50, 38, 50);

const renderer = new THREE.WebGLRenderer({
  canvas,
  antialias: true,
  powerPreference: "high-performance",
});
const pixelRatio = Math.min(window.devicePixelRatio, 2);
renderer.setPixelRatio(pixelRatio);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

// --- Pós-processamento: Bloom seletivo suave em HDR ---
const initW = Math.max(viewport.clientWidth, 1);
const initH = Math.max(viewport.clientHeight, 1);
const renderTarget = new THREE.WebGLRenderTarget(initW, initH, {
  type: THREE.HalfFloatType,
});

const composer = new EffectComposer(renderer, renderTarget);
composer.setPixelRatio(pixelRatio);
composer.addPass(new RenderPass(scene, camera));

const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(initW, initH),
  CONFIG.bloomStrength,
  CONFIG.bloomRadius,
  CONFIG.bloomThreshold
);
composer.addPass(bloomPass);
composer.addPass(new OutputPass());

// --- Controles de órbita ---
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.dampingFactor = 0.08;
controls.maxPolarAngle = Math.PI * 0.485;
controls.autoRotate = false;
controls.autoRotateSpeed = 0.6;

// --- Estado da cena ---
let modelRoot = null;
let floorGrid = null;
let selectedGroup = null;
let showGlass = true;
let showCallout = true;
let cameraAnim = null;
let defaultView = null;
let topDownView = null;

const groupStates = new Map();

function resizeRenderer() {
  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  if (w === 0 || h === 0) return;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  renderer.setSize(w, h, false);
  composer.setSize(w, h);
}

new ResizeObserver(resizeRenderer).observe(viewport);
resizeRenderer();

function formatLabel(rawName, index) {
  if (!rawName || !rawName.trim()) return `Setor ${String(index + 1).padStart(2, "0")}`;
  return rawName.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim();
}

function buildFloorGrid(center, minY, maxDim) {
  if (floorGrid) {
    scene.remove(floorGrid);
    floorGrid.geometry.dispose();
    floorGrid.material.dispose();
  }

  const radius = maxDim * 2.2;
  const step = Math.max(maxDim / 18, 0.25);

  const geo = new THREE.PlaneGeometry(radius * 2.2, radius * 2.2);
  geo.rotateX(-Math.PI / 2);

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      uCenter: { value: new THREE.Vector2(center.x, center.z) },
      uStep: { value: step },
      uRadius: { value: radius },
      uMinorColor: { value: new THREE.Color(0x1e3a5c) },
      uMajorColor: { value: new THREE.Color(0x2e5b8a) },
    },
    vertexShader: GRID_VERT,
    fragmentShader: GRID_FRAG,
    transparent: true,
    depthWrite: false,
  });

  floorGrid = new THREE.Mesh(geo, mat);
  floorGrid.position.set(center.x, minY - maxDim * 0.003, center.z);
  floorGrid.renderOrder = -1;
  floorGrid.raycast = () => {};
  floorGrid.visible = fltGrid.classList.contains("active");
  scene.add(floorGrid);
}

function computeCameraViews(object) {
  const box = new THREE.Box3().setFromObject(object);
  if (box.isEmpty()) return;

  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const maxDim = Math.max(size.x, size.y, size.z, 1);

  const fovRad = THREE.MathUtils.degToRad(camera.fov);
  const dist3d = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.38;
  const isoDir = new THREE.Vector3(0.76, 0.72, 0.92).normalize();

  defaultView = {
    pos: center.clone().addScaledVector(isoDir, dist3d),
    target: center.clone(),
  };

  const dist2d = (maxDim / (2 * Math.tan(fovRad / 2))) * 1.48;
  topDownView = {
    pos: new THREE.Vector3(center.x, center.y + dist2d, center.z + 0.01),
    target: center.clone(),
  };

  camera.near = Math.max(maxDim / 1000, 0.05);
  camera.far = Math.max(maxDim * 25, 3000);
  camera.updateProjectionMatrix();

  controls.minDistance = Math.max(maxDim * 0.05, 0.3);
  controls.maxDistance = Math.max(maxDim * 7, 500);

  buildFloorGrid(center, box.min.y, maxDim);
}

function snapToView(view) {
  if (!view) return;
  cameraAnim = null;
  camera.position.copy(view.pos);
  controls.target.copy(view.target);
  controls.enableDamping = false;
  controls.update();
  controls.enableDamping = true;
}

function animateToView(view) {
  if (!view) return;
  cameraAnim = {
    fromPos: camera.position.clone(),
    toPos: view.pos.clone(),
    fromTarget: controls.target.clone(),
    toTarget: view.target.clone(),
    t: 0,
  };
}

function getTopLevelGroup(obj) {
  let curr = obj;
  while (curr && curr.parent && curr.parent !== modelRoot) {
    curr = curr.parent;
  }
  return curr;
}

function applyHologramStyle(root) {
  const meshes = [];
  root.traverse((node) => {
    if (node.isMesh && node.geometry) meshes.push(node);
  });

  let idx = 0;
  for (const mesh of meshes) {
    const group = getTopLevelGroup(mesh);
    if (!groupStates.has(group)) {
      groupStates.set(group, {
        current: 0,
        target: 0,
        label: formatLabel(group.name, idx++),
        bodyMats: [],
        edgeMats: [],
        treeBtn: null,
        anchor: new THREE.Vector3(),
      });
    }
    const state = groupStates.get(group);

    if (!mesh.geometry.attributes.normal) {
      mesh.geometry.computeVertexNormals();
    }

    const bodyMat = new THREE.ShaderMaterial({
      uniforms: {
        uFillColor: { value: CONFIG.idle.fillColor.clone() },
        uFresnelColor: { value: CONFIG.idle.fresnelColor.clone() },
        uFillOpacity: { value: CONFIG.idle.fillOpacity },
        uFresnelOpacity: { value: CONFIG.idle.fresnelOpacity },
        uFresnelPower: { value: CONFIG.idle.fresnelPower },
        uGlassMult: { value: showGlass ? 1.0 : 0.0 },
      },
      vertexShader: HOLO_VERT,
      fragmentShader: HOLO_FRAG,
      transparent: true,
      depthWrite: false,
      side: THREE.FrontSide,
    });
    mesh.material = bodyMat;
    state.bodyMats.push(bodyMat);

    const edgesGeo = new THREE.EdgesGeometry(mesh.geometry, CONFIG.edgeAngleDeg);
    const edgeMat = new THREE.LineBasicMaterial({
      color: CONFIG.idle.edgeColor.clone(),
      transparent: true,
      opacity: CONFIG.idle.edgeOpacity,
      depthWrite: false,
      toneMapped: false,
    });
    const edgeLines = new THREE.LineSegments(edgesGeo, edgeMat);
    edgeLines.renderOrder = 1;
    edgeLines.raycast = () => {};
    mesh.add(edgeLines);
    state.edgeMats.push(edgeMat);
  }

  root.updateMatrixWorld(true);
  for (const [group, state] of groupStates.entries()) {
    const b = new THREE.Box3().setFromObject(group);
    if (!b.isEmpty()) {
      const c = b.getCenter(new THREE.Vector3());
      state.anchor.set(c.x, b.max.y, c.z);
    }
  }
}

function buildSystemTree() {
  systemTree.innerHTML = "";
  if (groupStates.size === 0) {
    const li = document.createElement("li");
    li.className = "tree-empty";
    li.textContent = "Nenhum setor encontrado";
    systemTree.appendChild(li);
    return;
  }

  for (const [group, state] of groupStates.entries()) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tree-btn";

    const dot = document.createElement("span");
    dot.className = "tree-dot";

    const name = document.createElement("span");
    name.className = "tree-name";
    name.textContent = state.label;

    btn.append(dot, name);
    btn.addEventListener("click", () => setSelected(group));
    li.appendChild(btn);
    systemTree.appendChild(li);

    state.treeBtn = btn;
  }
}

function hideCallout() {
  calloutCard.classList.add("hidden");
  calloutSvg.style.display = "none";
}

function updateCalloutPosition() {
  if (!selectedGroup || !showCallout || !groupStates.has(selectedGroup)) {
    hideCallout();
    return;
  }

  const state = groupStates.get(selectedGroup);
  const projected = state.anchor.clone().project(camera);

  if (projected.z > 1) {
    hideCallout();
    return;
  }

  const w = viewport.clientWidth;
  const h = viewport.clientHeight;
  const ax = (projected.x * 0.5 + 0.5) * w;
  const ay = (-projected.y * 0.5 + 0.5) * h;

  const padLeft = w > 900 ? 270 : 95;
  const padRight = w > 900 ? 290 : 95;
  const cx = Math.max(padLeft, Math.min(w - padRight, ax));
  const cy = Math.max(76, Math.min(h - 90, ay - 52));

  calloutTitle.textContent = state.label;
  calloutCard.style.left = `${cx}px`;
  calloutCard.style.top = `${cy}px`;
  calloutCard.classList.remove("hidden");

  calloutSvg.style.display = "block";
  calloutLine.setAttribute("x1", cx.toFixed(1));
  calloutLine.setAttribute("y1", cy.toFixed(1));
  calloutLine.setAttribute("x2", ax.toFixed(1));
  calloutLine.setAttribute("y2", ay.toFixed(1));
  calloutAnchor.setAttribute("cx", ax.toFixed(1));
  calloutAnchor.setAttribute("cy", ay.toFixed(1));
}

function setSelected(group) {
  const next = selectedGroup === group ? null : group;

  if (selectedGroup && groupStates.has(selectedGroup)) {
    const prev = groupStates.get(selectedGroup);
    prev.target = 0;
    if (prev.treeBtn) prev.treeBtn.classList.remove("active");
  }

  selectedGroup = next;

  if (selectedGroup && groupStates.has(selectedGroup)) {
    const cur = groupStates.get(selectedGroup);
    cur.target = 1;
    if (cur.treeBtn) {
      cur.treeBtn.classList.add("active");
      cur.treeBtn.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  } else {
    hideCallout();
  }
}

// --- Raycaster ---
const raycaster = new THREE.Raycaster();
const pointer = new THREE.Vector2();
let downPos = { x: 0, y: 0 };

function updatePointer(e) {
  const rect = canvas.getBoundingClientRect();
  pointer.x = ((e.clientX - rect.left) / rect.width) * 2 - 1;
  pointer.y = -((e.clientY - rect.top) / rect.height) * 2 + 1;
}

canvas.addEventListener("pointerdown", (e) => {
  downPos = { x: e.clientX, y: e.clientY };
  cameraAnim = null;
});

canvas.addEventListener("pointermove", (e) => {
  if (!modelRoot) return;
  updatePointer(e);
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObject(modelRoot, true);
  canvas.style.cursor = hits.length > 0 ? "pointer" : "grab";
});

canvas.addEventListener("pointerup", (e) => {
  if (e.button !== 0 || !modelRoot) return;
  if (Math.hypot(e.clientX - downPos.x, e.clientY - downPos.y) > 5) return;

  updatePointer(e);
  raycaster.setFromCamera(pointer, camera);
  const hits = raycaster.intersectObject(modelRoot, true);
  if (hits.length === 0) {
    setSelected(null);
    return;
  }

  setSelected(getTopLevelGroup(hits[0].object));
});

// --- Controles da interface ---
btn3d.addEventListener("click", () => {
  btn3d.classList.add("active");
  btn2d.classList.remove("active");
  animateToView(defaultView);
});

btn2d.addEventListener("click", () => {
  btn2d.classList.add("active");
  btn3d.classList.remove("active");
  controls.autoRotate = false;
  btnRotate.classList.remove("active");
  animateToView(topDownView);
});

btnRotate.addEventListener("click", () => {
  controls.autoRotate = !controls.autoRotate;
  btnRotate.classList.toggle("active", controls.autoRotate);
});

btnReset.addEventListener("click", () => {
  btn3d.classList.add("active");
  btn2d.classList.remove("active");
  controls.autoRotate = false;
  btnRotate.classList.remove("active");
  animateToView(defaultView);
});

fltGrid.addEventListener("click", () => {
  const on = fltGrid.classList.toggle("active");
  if (floorGrid) floorGrid.visible = on;
});

fltXray.addEventListener("click", () => {
  showGlass = fltXray.classList.toggle("active");
  for (const state of groupStates.values()) {
    for (const m of state.bodyMats) {
      m.uniforms.uGlassMult.value = showGlass ? 1.0 : 0.0;
    }
  }
});

fltCallout.addEventListener("click", () => {
  showCallout = fltCallout.classList.toggle("active");
  if (!showCallout) hideCallout();
});

// --- Carregamento do GLB ---
const loader = new GLTFLoader();

loader.load(
  CONFIG.glbUrl,
  (gltf) => {
    modelRoot = gltf.scene;
    applyHologramStyle(modelRoot);
    scene.add(modelRoot);
    computeCameraViews(modelRoot);
    snapToView(defaultView);
    buildSystemTree();
    loadingOverlay.classList.add("hidden");
  },
  (xhr) => {
    if (xhr.lengthComputable && xhr.total > 0) {
      progressBar.style.width = `${Math.min(100, Math.round((xhr.loaded / xhr.total) * 100))}%`;
    } else {
      progressBar.style.width = "65%";
    }
  },
  () => {
    loadingTitle.textContent = "Falha ao carregar planta";
    loadingTitle.classList.add("error");
    progressBar.style.width = "100%";
    progressBar.style.background = "#f87171";
  }
);

// --- Loop de animação ---
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const dt = Math.min(clock.getDelta(), 0.05);
  const alpha = 1 - Math.exp(-CONFIG.lerpSpeed * dt);

  if (cameraAnim) {
    cameraAnim.t = Math.min(1, cameraAnim.t + dt * 2.6);
    const ease = 1 - Math.pow(1 - cameraAnim.t, 3);
    camera.position.lerpVectors(cameraAnim.fromPos, cameraAnim.toPos, ease);
    controls.target.lerpVectors(cameraAnim.fromTarget, cameraAnim.toTarget, ease);
    if (cameraAnim.t >= 1) cameraAnim = null;
  }

  for (const state of groupStates.values()) {
    if (Math.abs(state.target - state.current) > 0.001) {
      state.current = THREE.MathUtils.lerp(state.current, state.target, alpha);
      const t = state.current;

      for (const m of state.bodyMats) {
        m.uniforms.uFillColor.value.lerpColors(CONFIG.idle.fillColor, CONFIG.selected.fillColor, t);
        m.uniforms.uFresnelColor.value.lerpColors(CONFIG.idle.fresnelColor, CONFIG.selected.fresnelColor, t);
        m.uniforms.uFillOpacity.value = THREE.MathUtils.lerp(CONFIG.idle.fillOpacity, CONFIG.selected.fillOpacity, t);
        m.uniforms.uFresnelOpacity.value = THREE.MathUtils.lerp(CONFIG.idle.fresnelOpacity, CONFIG.selected.fresnelOpacity, t);
        m.uniforms.uFresnelPower.value = THREE.MathUtils.lerp(CONFIG.idle.fresnelPower, CONFIG.selected.fresnelPower, t);
      }

      for (const e of state.edgeMats) {
        e.color.lerpColors(CONFIG.idle.edgeColor, CONFIG.selected.edgeColor, t);
        e.opacity = THREE.MathUtils.lerp(CONFIG.idle.edgeOpacity, CONFIG.selected.edgeOpacity, t);
      }
    }
  }

  controls.update();
  updateCalloutPosition();
  composer.render();
}

animate();