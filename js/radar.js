// RCS viewer: the camera is the radar. Left: model, right: polar plot of the RCS.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { STLLoader } from "three/addons/loaders/STLLoader.js";
import { OBJLoader } from "three/addons/loaders/OBJLoader.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { packTriangles, rcs, direction, waveNumber, toDb } from "./rcs-core.js";

const FREQ = 10e9;        // X-band
const SAMPLES = 3600;     // azimuth samples of the polar plot (0.1 deg)
const DB_MIN = -50, DB_MAX = 20; // fixed plot scale so models stay comparable
const WORK_PER_FRAME = 300000; // triangle evaluations per frame
const RAD = Math.PI / 180;
const EL_SPEED = 90 * RAD;     // camera tilt speed for the elevation controls, per second
const K = waveNumber(FREQ);
const LAMBDA = 2 * Math.PI / K;

const demoSelect = document.getElementById("demo");
const fileInput = document.getElementById("file");
const autoRotate = document.getElementById("autorotate");
const elevInput = document.getElementById("elev");
const elevOut = document.getElementById("elevout");
const radarButton = document.getElementById("radarview");
const pinButton = document.getElementById("pin");
const clearButton = document.getElementById("clearref");
const readout = document.getElementById("readout");
const RADAR_EL = -10 * RAD; // typical ground radar looks up at the target
const viewport = document.getElementById("viewport");
const polar = document.getElementById("polar");

const state = {
    model: null,           // current model for the solver
    ref: null,             // pinned reference model, drawn dashed for comparison
    cut: null, refCut: null, cutEl: 0, // finished azimuth cuts (dBsm) and their elevation
    job: null,             // cut in progress
    az: 0, el: 0, liveDb: -200,
    elTarget: null         // elevation the camera is moving to (slider / radar view)
};

// ---------------------------------------------------------------- 3D scene

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
viewport.appendChild(renderer.domElement);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.01, 1000);
camera.position.set(0.49, -0.17, 0.85); // 10 deg below, like a ground radar
const clock = new THREE.Clock();
const controls = new OrbitControls(camera, renderer.domElement);
controls.enableDamping = true;
controls.enablePan = false;
controls.autoRotate = true;
controls.autoRotateSpeed = 1; // one turn per minute

scene.add(new THREE.HemisphereLight(0x9fffd0, 0x000000, 0.35));
const radarLight = new THREE.DirectionalLight(0xffffff, 1.6); // follows the camera
scene.add(radarLight);

const model = new THREE.Group();
scene.add(model);

// ---------------------------------------------------------------- models

// Built-in models. Units are metres, +Z is the front, +Y is up.
const DEMOS = {
    f117: () => fetchObj("assets/models/f117.obj"),
    f4: () => fetchObj("assets/models/f4.obj"),
    cube: () => new THREE.BoxGeometry(1, 1, 1),
    plate: () => new THREE.BoxGeometry(1, 1, 0.01),
    cylinder: () => new THREE.CylinderGeometry(0.3, 0.3, 1, 64)
};

async function fetchObj(url) {
    return new OBJLoader().parse(await (await fetch(url)).text());
}

// All triangles of a geometry or object tree as world-space positions (9 floats each).
function triangles(source) {
    const out = [];
    const add = (geometry, matrix) => {
        let g = geometry.clone();
        if (matrix) g.applyMatrix4(matrix);
        if (g.index) g = g.toNonIndexed();
        const p = g.getAttribute("position");
        for (let i = 0; i < p.count - (p.count % 3); i++) out.push(p.getX(i), p.getY(i), p.getZ(i));
    };
    if (source.isBufferGeometry) {
        add(source);
    } else {
        source.updateMatrixWorld(true);
        source.traverse(o => o.isMesh && add(o.geometry, o.matrixWorld));
    }
    return new Float32Array(out);
}

// Solver data for a model. Large models have lobes far narrower than 0.1 deg,
// so a sliding median (up to 4 deg wide) shows the trend; small ones stay raw.
function solverModel(pos, name) {
    const ext = new THREE.Box3().setFromArray(pos).getSize(new THREE.Vector3());
    const size = Math.max(ext.x, ext.y, ext.z) || 1;
    const { tris, count } = packTriangles(pos);
    return { name, tris, count, smooth: Math.min(20, Math.floor(size / LAMBDA / 30)) };
}

// Centres the model (keeping its real size in metres) and rebuilds
// mesh, edges and ground grid.
function setModel(pos, name) {
    const box = new THREE.Box3().setFromArray(pos);
    const center = box.getCenter(new THREE.Vector3());
    const ext = box.getSize(new THREE.Vector3());
    const size = Math.max(ext.x, ext.y, ext.z) || 1;
    for (let i = 0; i < pos.length; i += 3) {
        pos[i] -= center.x;
        pos[i + 1] -= center.y;
        pos[i + 2] -= center.z;
    }

    for (const child of [...model.children]) {
        model.remove(child);
        child.traverse(o => {
            o.geometry?.dispose();
            o.material?.dispose();
        });
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute("position", new THREE.BufferAttribute(pos, 3));
    geometry.computeVertexNormals();
    model.add(new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({
        color: 0x0d3a22, side: THREE.DoubleSide,
        polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1
    })));
    model.add(new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 25),
        new THREE.LineBasicMaterial({ color: 0x3ef58b })));

    // ground grid and an arrow marking the front (0 deg)
    const floor = -ext.y / 2 - size * 0.02;
    const grid = new THREE.GridHelper(size * 2, 12, 0x1f7a48, 0x0c2a19);
    grid.position.y = floor;
    model.add(grid);
    model.add(new THREE.ArrowHelper(new THREE.Vector3(0, 0, 1),
        new THREE.Vector3(0, floor, ext.z / 2 + size * 0.1),
        size * 0.25, 0xffb454, size * 0.06, size * 0.035));

    // keep the viewing direction, fit the bounding sphere into the view;
    // flat models (aircraft) look smaller than their sphere, so they may come closer
    const radius = ext.length() / 2;
    const margin = 0.9 + 0.4 * ext.y / size;
    const dist = margin * radius / Math.sin(camera.fov / 2 * RAD);
    camera.position.setLength(dist);
    camera.near = dist / 100;
    camera.far = dist * 20;
    camera.updateProjectionMatrix();
    controls.minDistance = radius * 1.2;
    controls.maxDistance = dist * 3;

    state.model = solverModel(pos, name);
    state.cut = null;
    startCut(state.el);
}

async function loadFile(file) {
    const ext = file.name.split(".").pop().toLowerCase();
    try {
        let source;
        if (ext === "stl") source = new STLLoader().parse(await file.arrayBuffer());
        else if (ext === "obj") source = new OBJLoader().parse(await file.text());
        else if (ext === "glb") source = (await new GLTFLoader().parseAsync(await file.arrayBuffer(), "")).scene;
        else throw new Error("unsupported format ." + ext);

        const pos = triangles(source);
        if (pos.length === 0) throw new Error("no triangles found");
        const custom = demoSelect.querySelector('option[value="custom"]');
        custom.disabled = false;
        custom.textContent = file.name;
        demoSelect.value = "custom";
        setModel(pos, file.name);
    } catch (err) {
        alert("Could not load model: " + err.message);
    }
}

// ---------------------------------------------------------------- RCS

// The azimuth cut is computed a few samples per frame so the page stays smooth.
// Model and reference are always computed at the same elevation.
function startCut(el) {
    state.job = { el, i: 0, out: new Float32Array(SAMPLES), refOut: new Float32Array(SAMPLES) };
}

function stepCut() {
    const job = state.job, m = state.model, r = state.ref;
    if (!job || !m) return;
    const n = Math.max(1, Math.floor(WORK_PER_FRAME / (m.count + (r ? r.count : 0) || 1)));
    for (let k = 0; k < n && job.i < SAMPLES; k++, job.i++) {
        const d = direction((job.i / SAMPLES) * 2 * Math.PI, job.el);
        job.out[job.i] = toDb(rcs(m.tris, m.count, K, d[0], d[1], d[2]));
        if (r) job.refOut[job.i] = toDb(rcs(r.tris, r.count, K, d[0], d[1], d[2]));
    }
    if (job.i === SAMPLES) {
        state.cut = medianFilter(job.out, m.smooth);
        state.refCut = r ? medianFilter(job.refOut, r.smooth) : null;
        state.cutEl = job.el;
        state.job = null;
    }
}

function medianFilter(values, half) {
    if (half < 1) return values;
    const n = values.length;
    const out = new Float32Array(n);
    const win = new Float32Array(2 * half + 1);
    for (let i = 0; i < n; i++) {
        for (let j = -half; j <= half; j++) win[j + half] = values[(i + j + n) % n];
        win.sort();
        out[i] = win[half];
    }
    return out;
}

// ---------------------------------------------------------------- polar plot

const ctx = polar.getContext("2d");
const C = { green: "#3ef58b", dim: "#1f7a48", muted: "#6f8a78", amber: "#ffb454", ref: "#a8b8ad", font: "monospace" };

function drawPolar() {
    const W = polar.width, H = polar.height, s = W / 400;
    const cx = W / 2, cy = H / 2, R = W / 2 - 34 * s;

    const top = DB_MAX, bottom = DB_MIN;
    const radius = db => R * (Math.min(Math.max(db, bottom), top) - bottom) / (top - bottom);
    const pt = (az, r) => [cx + r * Math.sin(az), cy - r * Math.cos(az)];

    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, W, H);
    ctx.font = `${10 * s}px ${C.font}`;
    ctx.lineWidth = s;

    // rings every 10 dB with labels
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    for (let db = bottom + 10; db <= top; db += 10) {
        ctx.strokeStyle = db === top ? C.dim : "rgba(31,122,72,0.45)";
        ctx.setLineDash(db === top ? [] : [3 * s, 4 * s]);
        ctx.beginPath();
        ctx.arc(cx, cy, radius(db), 0, 2 * Math.PI);
        ctx.stroke();
        const [x, y] = pt(18 * RAD, radius(db));
        ctx.fillStyle = C.muted;
        ctx.fillText(db === 0 ? "0 = 1 m²" : db, x + 3 * s, y);
    }
    ctx.setLineDash([]);

    // spokes every 30 deg
    ctx.textAlign = "center";
    for (let a = 0; a < 360; a += 30) {
        const [x, y] = pt(a * RAD, R);
        ctx.strokeStyle = "rgba(31,122,72,0.35)";
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(x, y);
        ctx.stroke();
        const [lx, ly] = pt(a * RAD, R + 16 * s);
        ctx.fillStyle = a === 0 ? C.amber : C.muted;
        ctx.fillText(a === 0 ? "0° front" : a + "°", lx, ly);
    }

    // RCS footprints: reference dashed, current model filled
    const outline = cut => {
        ctx.beginPath();
        for (let i = 0; i <= SAMPLES; i++) {
            const [x, y] = pt((i / SAMPLES) * 2 * Math.PI, radius(cut[i % SAMPLES]));
            i ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        }
    };
    if (state.refCut) {
        outline(state.refCut);
        ctx.strokeStyle = C.ref;
        ctx.lineWidth = 1.2 * s;
        ctx.setLineDash([4 * s, 3 * s]);
        ctx.stroke();
        ctx.setLineDash([]);
    }
    if (state.cut) {
        outline(state.cut);
        ctx.fillStyle = "rgba(62,245,139,0.13)";
        ctx.fill();
        ctx.strokeStyle = state.job ? C.dim : C.green;
        ctx.lineWidth = 1.2 * s;
        ctx.stroke();
    }


    // needle towards the radar (camera) with the live value
    const [nx, ny] = pt(state.az, R);
    const [vx, vy] = pt(state.az, radius(state.liveDb));
    ctx.strokeStyle = ctx.fillStyle = C.amber;
    ctx.lineWidth = 1.5 * s;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(nx, ny);
    ctx.stroke();
    for (const [x, y] of [[nx, ny], [vx, vy]]) {
        ctx.beginPath();
        ctx.arc(x, y, 4.5 * s, 0, 2 * Math.PI);
        ctx.fill();
    }

    ctx.textAlign = "left";
    ctx.textBaseline = "top";
    ctx.font = `bold ${13 * s}px ${C.font}`;
    ctx.fillText(state.cut ? `σ ${state.liveDb.toFixed(1)} dBsm` : "σ ...", 8 * s, 8 * s);
    ctx.font = `${10 * s}px ${C.font}`;
    ctx.fillStyle = C.muted;
    const elDeg = Math.round(state.el / RAD);
    const where = elDeg < 0 ? "radar below" : elDeg > 0 ? "radar above" : "radar level";
    ctx.fillText(`az ${(state.az / RAD).toFixed(0)}°  el ${elDeg}° · ${where}`, 8 * s, 26 * s);
}

// ---------------------------------------------------------------- readout

// A large conducting sphere has sigma = pi r^2 from every direction,
// so any RCS can be expressed as the diameter of an equivalent sphere.
const OBJECTS = [
    [0.008, "pea"], [0.016, "marble"], [0.043, "golf ball"], [0.067, "tennis ball"],
    [0.22, "football"], [0.65, "gym ball"]
];

function sphereText(db) {
    const d = 2 * Math.sqrt(Math.pow(10, db / 10) / Math.PI);
    const size = d < 0.01 ? (d * 1000).toFixed(1) + " mm"
        : d < 1 ? (d * 100).toFixed(d < 0.1 ? 1 : 0) + " cm"
        : d.toFixed(1) + " m";
    const near = OBJECTS.find(([od]) => Math.abs(Math.log(d / od)) < Math.log(1.5));
    return `Ø ${size} sphere` + (near ? ` ≈ ${near[1]}` : "");
}

let lastReadout = 0;

function updateReadout() {
    const now = performance.now();
    if (now - lastReadout < 150) return;
    lastReadout = now;
    const i = Math.round(state.az / (2 * Math.PI) * SAMPLES) % SAMPLES;
    const column = (m, cut, cls, mark) => {
        if (!m) return "";
        const value = cut ? `${cut[i].toFixed(1)} dBsm\n  ${sphereText(cut[i])}` : "computing ...";
        return `<div class="${cls}">${mark} ${escapeHtml(m.name)}\n  ${value}</div>`;
    };
    readout.innerHTML = column(state.model, state.cut, "rcs-now", "━")
        + column(state.refCut && state.ref, state.refCut, "rcs-ref", "┅");
}

function escapeHtml(text) {
    return text.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
}

// ---------------------------------------------------------------- loop

const dir = new THREE.Vector3();

// Tilts the camera towards state.elTarget, keeping azimuth and distance.
function tiltCamera(dt) {
    if (state.elTarget === null) return;
    const diff = state.elTarget - state.el;
    const el = Math.abs(diff) <= EL_SPEED * dt ? state.elTarget : state.el + Math.sign(diff) * EL_SPEED * dt;
    if (el === state.elTarget) state.elTarget = null;
    const d = direction(state.az, el);
    const dist = camera.position.length();
    camera.position.set(d[0], d[1], d[2]).multiplyScalar(dist);
}

function frame() {
    const dt = Math.min(clock.getDelta(), 0.1);
    tiltCamera(dt);
    controls.update(dt);
    radarLight.position.copy(camera.position);

    dir.copy(camera.position).normalize();
    state.az = (Math.atan2(-dir.x, dir.z) + 2 * Math.PI) % (2 * Math.PI);
    state.el = Math.asin(dir.y);
    const elDeg = Math.round(state.el / RAD);
    if (document.activeElement !== elevInput) elevInput.value = elDeg;
    elevOut.textContent = elDeg + "°";
    if (state.cut) state.liveDb = state.cut[Math.round(state.az / (2 * Math.PI) * SAMPLES) % SAMPLES];

    // tilt the camera -> recompute the cut for the new elevation
    const target = state.job ? state.job.el : state.cutEl;
    if (state.model && Math.abs(state.el - target) > RAD) startCut(state.el);
    stepCut();

    renderer.render(scene, camera);
    drawPolar();
    updateReadout();
    requestAnimationFrame(frame);
}

function resize() {
    const w = viewport.clientWidth;
    renderer.setSize(w, w);
    camera.aspect = 1;
    camera.updateProjectionMatrix();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    polar.width = polar.height = Math.round(polar.clientWidth * dpr);
}

function demoName(value) {
    return demoSelect.querySelector(`option[value="${value}"]`).textContent;
}

async function loadDemo(value) {
    setModel(triangles(await DEMOS[value]()), demoName(value));
}

demoSelect.addEventListener("change", () => {
    if (DEMOS[demoSelect.value]) loadDemo(demoSelect.value);
});
fileInput.addEventListener("change", () => {
    if (fileInput.files[0]) loadFile(fileInput.files[0]);
    fileInput.value = "";
});
autoRotate.addEventListener("change", () => controls.autoRotate = autoRotate.checked);
elevInput.addEventListener("input", () => state.elTarget = elevInput.value * RAD);
radarButton.addEventListener("click", () => state.elTarget = RADAR_EL);

// Pin the current model and its curve as dashed reference, then pick another model.
pinButton.addEventListener("click", () => {
    if (!state.model) return;
    state.ref = state.model;
    state.refCut = state.cut;
    if (state.job) startCut(state.job.el); // restart so the reference is computed in full
    clearButton.hidden = false;
});
clearButton.addEventListener("click", () => {
    state.ref = state.refCut = null;
    clearButton.hidden = true;
});
new ResizeObserver(resize).observe(viewport);

resize();
loadDemo(demoSelect.value);
requestAnimationFrame(frame);
