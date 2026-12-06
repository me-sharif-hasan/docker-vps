// The 3D server on the landing page. Procedural geometry only: no model, no
// texture files, nothing to download except this bundle. Built into
// ../scene.js by `npm run build` in landing/ (the built file is committed).
//
// Stages the page drives with setStage():
//   0 idle     rack at rest, LEDs breathing
//   1 launch   one server slides out of the rack and lights up
//   2 connect  packets stream into it (SSH / console)
//   3 run      ports open, service glows
//   4 protect  a snapshot copies down to the storage unit, restore points appear
import {
  WebGLRenderer, Scene, PerspectiveCamera, Color, Group, BoxGeometry, PlaneGeometry, SphereGeometry,
  MeshStandardMaterial, MeshBasicMaterial, LineBasicMaterial, Mesh, LineSegments, EdgesGeometry, InstancedMesh,
  Object3D, PMREMGenerator, CanvasTexture, SRGBColorSpace, AdditiveBlending, ACESFilmicToneMapping,
  DirectionalLight, HemisphereLight, Vector3, QuadraticBezierCurve3, DynamicDrawUsage
} from 'three'
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js'

const N = 8               // servers in the rack
const YOURS = 4           // the one the visitor "launches"
const STORE = 0           // the storage unit that receives backups
const PITCH = 0.235
const UNIT_W = 1.5, UNIT_H = 0.2, UNIT_D = 1.0
const LIME = new Color('#c8ff2e')
const DIM = new Color('#1d3a2a')
const clamp01 = (v) => Math.min(1, Math.max(0, v))
const ease = (t) => t * t * (3 - 2 * t)

function canvasTex (w, h, draw) {
  const c = document.createElement('canvas')
  c.width = w; c.height = h
  draw(c.getContext('2d'), w, h)
  const t = new CanvasTexture(c)
  t.colorSpace = SRGBColorSpace
  return t
}

const ventTexture = () => canvasTex(512, 64, (g, w, h) => {
  g.fillStyle = '#20252d'; g.fillRect(0, 0, w, h)
  g.fillStyle = '#0b0d10'
  for (let x = 150; x < w - 20; x += 11) for (let y = 12; y < h - 10; y += 9) g.fillRect(x, y, 6, 4)
  g.fillStyle = '#3a414d'; g.fillRect(0, 0, w, 2); g.fillRect(0, h - 2, w, 2)
  g.fillStyle = '#4a5260'; g.fillRect(20, 40, 56, 3)
})

const glowTexture = () => canvasTex(64, 64, (g, w, h) => {
  const r = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2)
  r.addColorStop(0, 'rgba(255,255,255,1)'); r.addColorStop(0.35, 'rgba(255,255,255,.35)'); r.addColorStop(1, 'rgba(255,255,255,0)')
  g.fillStyle = r; g.fillRect(0, 0, w, h)
})

export function createScene (canvas, opts = {}) {
  const reduced = !!opts.reduced
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'default' })
  renderer.setClearColor(0x000000, 0)
  renderer.toneMapping = ACESFilmicToneMapping
  renderer.toneMappingExposure = 1.05
  let dpr = Math.min(window.devicePixelRatio || 1, 1.75)
  renderer.setPixelRatio(dpr)

  const scene = new Scene()
  const pmrem = new PMREMGenerator(renderer)
  const room = new RoomEnvironment()
  scene.environment = pmrem.fromScene(room, 0.04).texture
  scene.environmentIntensity = 1.15
  room.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose() })
  pmrem.dispose()

  const camera = new PerspectiveCamera(30, 1, 0.1, 50)
  const rim = new DirectionalLight('#c8ff2e', 2.4); rim.position.set(-3, 2, -3); scene.add(rim)
  const key = new DirectionalLight('#dfe8ff', 2.6); key.position.set(3, 3, 4); scene.add(key)
  scene.add(new HemisphereLight('#9fb4d8', '#15171c', 0.9))

  const rack = new Group()
  scene.add(rack)
  const yOf = (i) => (i - (N - 1) / 2) * PITCH
  const H = (N - 1) * PITCH + UNIT_H + 0.18

  // frame
  const frameMat = new MeshStandardMaterial({ color: '#363c46', metalness: 0.7, roughness: 0.34 })
  const post = new BoxGeometry(0.06, H, 0.06)
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const m = new Mesh(post, frameMat); m.position.set(sx * 0.82, 0, sz * 0.56); rack.add(m)
  }
  for (const sy of [-1, 1]) {
    const m = new Mesh(new BoxGeometry(1.74, 0.05, 1.2), frameMat); m.position.y = sy * (H / 2); rack.add(m)
  }

  // chassis + faces
  const chassis = new InstancedMesh(new BoxGeometry(UNIT_W, UNIT_H, UNIT_D), new MeshStandardMaterial({ color: '#4a525e', metalness: 0.55, roughness: 0.34 }), N)
  const faces = new InstancedMesh(new PlaneGeometry(UNIT_W - 0.04, UNIT_H - 0.03), new MeshStandardMaterial({ map: ventTexture(), metalness: 0.5, roughness: 0.55 }), N)
  chassis.instanceMatrix.setUsage(DynamicDrawUsage); faces.instanceMatrix.setUsage(DynamicDrawUsage)
  rack.add(chassis, faces)

  // LEDs (3 per unit) and their glow
  const LEDS = N * 3
  const ledGeo = new BoxGeometry(0.034, 0.034, 0.012)
  const leds = new InstancedMesh(ledGeo, new MeshBasicMaterial({ toneMapped: false }), LEDS)
  const glows = new InstancedMesh(new PlaneGeometry(0.2, 0.2), new MeshBasicMaterial({ map: glowTexture(), transparent: true, blending: AdditiveBlending, depthWrite: false, toneMapped: false }), LEDS)
  leds.instanceMatrix.setUsage(DynamicDrawUsage); glows.instanceMatrix.setUsage(DynamicDrawUsage)
  leds.instanceColor = null
  rack.add(leds, glows)
  const phases = Array.from({ length: LEDS }, () => ({ p: Math.random() * 6.28, r: 1.5 + Math.random() * 3.5 }))

  // service strip across the front of YOURS
  const strip = new Mesh(new BoxGeometry(UNIT_W - 0.1, 0.012, 0.01), new MeshBasicMaterial({ color: LIME, toneMapped: false, transparent: true, opacity: 0 }))
  rack.add(strip)

  // port lights (right side of YOURS) and restore points (right side of STORE)
  const ports = new InstancedMesh(new BoxGeometry(0.05, 0.05, 0.012), new MeshBasicMaterial({ toneMapped: false }), 5)
  const pips = new InstancedMesh(new BoxGeometry(0.07, 0.035, 0.012), new MeshBasicMaterial({ toneMapped: false }), 3)
  ports.instanceMatrix.setUsage(DynamicDrawUsage); pips.instanceMatrix.setUsage(DynamicDrawUsage)
  rack.add(ports, pips)

  // packets
  const PK = 26
  const packets = new InstancedMesh(new SphereGeometry(0.02, 8, 6), new MeshBasicMaterial({ color: LIME, toneMapped: false }), PK)
  packets.instanceMatrix.setUsage(DynamicDrawUsage)
  rack.add(packets)
  const curve = new QuadraticBezierCurve3(new Vector3(-2.7, yOf(YOURS) + 0.9, 2.6), new Vector3(-1.2, yOf(YOURS) + 0.2, 1.7), new Vector3(-0.62, yOf(YOURS), UNIT_D / 2 + 0.05))

  // backup ghost
  const ghost = new LineSegments(new EdgesGeometry(new BoxGeometry(UNIT_W, UNIT_H, UNIT_D)), new LineBasicMaterial({ color: LIME, transparent: true, opacity: 0, toneMapped: false }))
  rack.add(ghost)

  // floor glow
  const floor = new Mesh(new PlaneGeometry(4.6, 4.6), new MeshBasicMaterial({ map: glowTexture(), color: LIME, transparent: true, opacity: 0.12, blending: AdditiveBlending, depthWrite: false, toneMapped: false }))
  floor.rotation.x = -Math.PI / 2; floor.position.y = -H / 2 - 0.1
  scene.add(floor)

  // state
  const st = { stage: 0, slide: 0, beam: 0, ports: 0, backup: 0, boost: 0 }
  let target = 0
  let px = 0, py = 0, pxT = 0, pyT = 0
  let t = 0
  let wide = true
  const tmp = new Object3D()
  const col = new Color()
  const anchor = new Vector3()
  const v = new Vector3()

  const place = (mesh, i, x, y, z, s = 1) => { tmp.position.set(x, y, z); tmp.scale.setScalar(s); tmp.updateMatrix(); mesh.setMatrixAt(i, tmp.matrix) }

  function frame (dt) {
    t += dt
    const k = reduced ? 1 : 1 - Math.exp(-dt * 3.2)
    st.slide += ((target >= 1 ? 1 : 0) - st.slide) * k
    st.beam += ((target >= 2 ? 1 : 0) - st.beam) * k
    st.ports += ((target >= 3 ? 1 : 0) - st.ports) * k
    st.backup += ((target >= 4 ? 1 : 0) - st.backup) * k
    px += (pxT - px) * (reduced ? 1 : 1 - Math.exp(-dt * 4)); py += (pyT - py) * (reduced ? 1 : 1 - Math.exp(-dt * 4))

    const slideZ = ease(st.slide) * 0.5
    const yY = yOf(YOURS), yS = yOf(STORE)

    // chassis + faces
    for (let i = 0; i < N; i++) {
      const z = i === YOURS ? slideZ : 0
      place(chassis, i, 0, yOf(i), z, 1)
      place(faces, i, 0, yOf(i), z + UNIT_D / 2 + 0.002, 1)
    }
    chassis.instanceMatrix.needsUpdate = true; faces.instanceMatrix.needsUpdate = true

    // LEDs
    for (let i = 0; i < N; i++) {
      const z = (i === YOURS ? slideZ : 0) + UNIT_D / 2 + 0.01
      for (let j = 0; j < 3; j++) {
        const idx = i * 3 + j
        let b
        if (i === YOURS) b = 0.25 + 0.75 * ease(st.slide)
        else if (i === STORE && st.backup > 0.5) b = 0.5 + 0.5 * Math.abs(Math.sin(t * 6 + j))
        else { const ph = phases[idx]; b = 0.18 + (Math.sin(t * ph.r + ph.p) > 0.55 ? 0.7 : 0) }
        col.copy(i === YOURS ? LIME : DIM).lerp(LIME, i === YOURS ? 0 : b * 0.55).multiplyScalar(0.25 + b)
        leds.setColorAt(idx, col)
        const x = -0.62 + j * 0.065
        place(leds, idx, x, yOf(i) + 0.035, z)
        place(glows, idx, x, yOf(i) + 0.035, z + 0.004, 0.15 + b * (i === YOURS ? 1.5 : 0.9))
        glows.setColorAt(idx, col.clone().multiplyScalar(i === YOURS ? 1 : 0.7))
      }
    }
    leds.instanceMatrix.needsUpdate = true; glows.instanceMatrix.needsUpdate = true
    if (leds.instanceColor) leds.instanceColor.needsUpdate = true
    if (glows.instanceColor) glows.instanceColor.needsUpdate = true

    // service strip
    strip.position.set(0, yY - 0.075, slideZ + UNIT_D / 2 + 0.012)
    strip.material.opacity = ease(st.ports) * (0.65 + 0.35 * Math.sin(t * 3))

    // ports
    for (let i = 0; i < 5; i++) {
      place(ports, i, 0.4 + i * 0.075, yY + 0.03, slideZ + UNIT_D / 2 + 0.012)
      const on = st.ports * 5 > i + 0.5 && i < 3
      col.copy(on ? LIME : DIM).multiplyScalar(on ? 1.1 : 0.7)
      ports.setColorAt(i, col)
    }
    ports.instanceMatrix.needsUpdate = true; if (ports.instanceColor) ports.instanceColor.needsUpdate = true

    // restore points
    for (let i = 0; i < 3; i++) {
      place(pips, i, 0.5 + i * 0.1, yS + 0.03, UNIT_D / 2 + 0.012, 1)
      const on = st.backup > 0.4 + i * 0.15
      col.copy(on ? LIME : DIM).multiplyScalar(on ? 1.1 : 0.5)
      pips.setColorAt(i, col)
    }
    pips.instanceMatrix.needsUpdate = true; if (pips.instanceColor) pips.instanceColor.needsUpdate = true

    // packets
    for (let i = 0; i < PK; i++) {
      const u = (t * 0.32 + i / PK) % 1
      curve.getPoint(u, v)
      v.z += slideZ * u
      place(packets, i, v.x, v.y, v.z, st.beam * Math.sin(Math.PI * u) * 1.4)
    }
    packets.instanceMatrix.needsUpdate = true

    // backup ghost travels YOURS -> STORE on a loop
    const cyc = reduced ? 0.5 : (t * 0.36) % 1
    const gp = ease(clamp01(cyc / 0.8))
    ghost.position.set(0.14 * Math.sin(Math.PI * gp), yY + (yS - yY) * gp, slideZ * (1 - gp) + 0.08 * Math.sin(Math.PI * gp))
    ghost.material.opacity = st.backup * (cyc < 0.85 ? 0.85 : (1 - cyc) * 5.6)

    floor.material.opacity = 0.1 + 0.16 * ease(st.slide) + 0.1 * st.ports

    // camera + rack pose
    const sway = reduced ? 0 : Math.sin(t * 0.25) * 0.05
    rack.rotation.y = -0.5 + px * 0.18 + sway
    rack.rotation.x = py * 0.05
    const focus = ease(st.slide) * 0.16 + ease(st.backup) * -0.12
    camera.position.set(2.5, 0.75 + (yY * 0.25) * ease(st.slide), 5.5 - focus * 4)
    camera.lookAt(0, ease(st.slide) * yY * 0.35 * (1 - st.backup), 0)

    renderer.render(scene, camera)

    if (opts.onFrame) {
      anchor.set(0.2, yY + 0.12, slideZ + UNIT_D / 2 + 0.02)
      rack.localToWorld(anchor)
      anchor.project(camera)
      opts.onFrame({ x: (anchor.x * 0.5 + 0.5) * size.w, y: (-anchor.y * 0.5 + 0.5) * size.h, stage: target })
    }
  }

  // sizing
  const size = { w: 1, h: 1 }
  function resize () {
    const r = canvas.getBoundingClientRect()
    size.w = Math.max(1, Math.round(r.width)); size.h = Math.max(1, Math.round(r.height))
    renderer.setSize(size.w, size.h, false)
    camera.aspect = size.w / size.h
    camera.fov = camera.aspect > 1.2 ? 30 : camera.aspect > 0.8 ? 36 : 44
    camera.updateProjectionMatrix()
    if (reduced) frame(1)
  }

  // loop with automatic quality drop on slow machines
  let running = false, last = 0, slow = 0, counted = 0, tuned = false
  function loop (now) {
    const dt = Math.min(0.05, (now - last) / 1000 || 0.016)
    last = now
    if (!tuned && ++counted > 20) {
      slow += dt > 0.032 ? 1 : 0
      if (counted === 100) {
        tuned = true
        if (slow > 35 && dpr > 1) { dpr = 1; renderer.setPixelRatio(1); resize() }
        if (slow > 60) glows.visible = false
      }
    }
    frame(dt)
  }
  function setActive (on) {
    if (reduced) return
    if (on && !running) { running = true; last = performance.now(); renderer.setAnimationLoop(loop) }
    else if (!on && running) { running = false; renderer.setAnimationLoop(null) }
  }

  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); setActive(false); if (opts.onLost) opts.onLost() })
  resize()
  frame(0.016)

  return {
    resize,
    setActive,
    setStage (n) { target = n; if (reduced) frame(1) },
    pointer (x, y) { pxT = x; pyT = y; if (reduced) frame(1) },
    dispose () { setActive(false); renderer.dispose() }
  }
}
