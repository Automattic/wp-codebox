import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { composeMusicCues, composePlan, cubicEase, frameAddress, gapSpeedups, idleGaps, MAX_FOLLOW_TARGETS, MAX_SCENE_ADDRESSES, readComposeSource, retimedMs, zoomCropExpression } from "../packages/runtime-playground/src/video-compose-plan.js"
import { captionY, cardFilter, joinFilter, sceneFilter } from "../packages/runtime-playground/src/video-compose-motion.js"
import { readComposeLogo } from "../packages/runtime-playground/src/video-compose-logo.js"
import { MUSIC_SAMPLE_RATE, renderComposeMusic } from "../packages/runtime-playground/src/video-compose-music.js"
import { readVideoComposeSpec, validateVideoComposeSpec, VideoComposeError } from "../packages/runtime-playground/src/video-compose-spec.js"

const schema = "wp-codebox/video-compose-spec/v1"
const output = { aspect: "16:9", width: 1920, fps: 30 }
const scene = { from: { step: 0 }, to: { step: 1 } }
const card = { title: "Hello", subtitle: "World", duration_ms: 1000 }
const validate = (patch: object = {}) => validateVideoComposeSpec({ schema, output, ...patch })
const source = {
  width: 1200, height: 800, durationMs: 4000, truncated: false,
  steps: [{ startMs: 0, endMs: 1000 }, { startMs: 2000, endMs: 3000, pointer: { x: 1199, y: 0 } }],
}
const fails = (message: RegExp, code = "invalid-spec") => ({ name: "VideoComposeError", code, message })

test("strict spec validation rejects invalid shapes, ranges and unknown keys at every level", () => {
  const cases: Array<[object, RegExp]> = [
    [{ schema: "unknown" }, /schema/], [{ path: "/etc/passwd" }, /unknown field "path"/],
    [{ output: { ...output, filters: "scale=1:1" } }, /output has unknown field/],
    [{ output: { ...output, aspect: "3:2" } }, /output.aspect/],
    ...[479, 3841, 480.5, 481, "480", NaN].map((width): [object, RegExp] => [{ output: { ...output, width } }, /output.width/]),
    [{ output: { ...output, fps: 24 } }, /output.fps/],
    [{ theme: null }, /theme must be an object/], [{ theme: { css: "body{}" } }, /theme has unknown field/],
    [{ theme: { background: "#fff" } }, /theme.background/], [{ theme: { accent: "red" } }, /theme.accent/],
    [{ theme: { text: "#000000\n" } }, /theme.text/], [{ theme: { font: "custom" } }, /theme.font/],
    [{ theme: { title_font: "recoleta" } }, /theme.title_font/], [{ theme: { title_weight: 400 } }, /theme.title_weight/],
    [{ frame: { image: "https://example.com" } }, /frame has unknown field/], [{ frame: { style: "iframe" } }, /frame.style/],
    [{ frame: { url: "x".repeat(81) } }, /frame.url/], [{ frame: { host: "x".repeat(81) } }, /frame.host/],
    [{ frame: { url: "example.com", host: "example.com" } }, /frame takes url .* or host/], [{ frame: { padding: 513 } }, /frame.padding/],
    [{ frame: { radius: -1 } }, /frame.radius/], [{ frame: { shadow: "true" } }, /frame.shadow/],
    [{ intro: { ...card, html: "<p>" } }, /intro has unknown field/], [{ intro: { ...card, title: "🎬".repeat(61) } }, /intro.title/],
    [{ outro: { ...card, subtitle: "x".repeat(121) } }, /outro.subtitle/], [{ intro: { ...card, duration_ms: 799 } }, /intro.duration_ms/],
    [{ outro: { ...card, duration_ms: 6001 } }, /outro.duration_ms/],
    [{ intro: { ...card, template: "html" } }, /intro.template must be one of title, kinetic, prompt, end/],
    [{ outro: { ...card, template: "kinetic", title: "x".repeat(61) } }, /outro.title must be plain text of at most 60/],
    [{ intro: { ...card, template: "prompt", title: "x".repeat(141) } }, /intro.title must be plain text of at most 140/],
    [{ idle: { speedup: 0, min_gap_ms: 100 } }, /idle.speedup/], [{ idle: { speedup: 9, min_gap_ms: 100 } }, /idle.speedup/],
    [{ idle: { speedup: 3, min_gap_ms: 0 } }, /idle.min_gap_ms/], [{ idle: { speedup: 3, min_gap_ms: 1, max_gap_ms: 99 } }, /idle.max_gap_ms/],
    [{ idle: { speedup: 3, min_gap_ms: 1, max_gap_ms: 1.5e3 + 0.5 } }, /idle.max_gap_ms/], [{ idle: { speedup: 3, min_gap_ms: 100, unknown: true } }, /idle has unknown field/],
    [{ transitions: "wipe" }, /transitions/], [{ scenes: null }, /scenes must be an array/], [{ scenes: [] }, /scenes must be an array/],
    [{ scenes: Array(41).fill(scene) }, /1 to 40/], [{ scenes: [{ ...scene, css: "" }] }, /scenes\[0\] has unknown field/],
    ...[
      [{ caption: 1 }, /caption/], [{ caption: "x".repeat(141) }, /caption/],
      [{ from: { step: 0, ms: 0 } }, /exactly one/], [{ from: { frame: 2 } }, /unknown field/],
      [{ from: { step: -1 } }, /from.step/], [{ to: { step: 1000 } }, /to.step/], [{ to: { ms: 1.5 } }, /to.ms/],
      [{ speed: Infinity }, /speed/], [{ speed: 0.49 }, /speed/], [{ speed: 4.1 }, /speed/],
      [{ zoom: { to: { x: 0, y: -1 }, scale: 2 } }, /zoom.to.y/], [{ zoom: { to: { x: NaN, y: 0 }, scale: 2 } }, /zoom.to.x/],
      [{ zoom: { to: { x: 1, y: 1, css: "" }, scale: 2 } }, /zoom.to has unknown field/],
      [{ zoom: { to: "pointer", scale: 3.01 } }, /zoom.scale/], [{ zoom: { to: "pointer", scale: 0.9 } }, /zoom.scale/],
      [{ zoom: { to: "pointer", scale: 1, filter: "" } }, /zoom has unknown field/], [{ zoom: { to: "camera", scale: 2 } }, /zoom.to must be an object/],
    ].map(([patch, regex]): [object, RegExp] => [{ scenes: [{ ...scene, ...(patch as object) }] }, regex as RegExp]),
  ]
  for (const [patch, regex] of cases) assert.throws(() => validate(patch), fails(regex))
  assert.equal(validate({ scenes: Array(40).fill(scene) }).scenes?.length, 40)
  assert.throws(() => validateVideoComposeSpec([]), VideoComposeError)
})

test("music validation accepts only closed choices for mood, key, mode, tempo, progression, energy and sfx", () => {
  const cases: Array<[object, RegExp]> = [
    [{}, /music.mood must be one of upbeat, calm, cinematic/], [{ mood: "epic" }, /music.mood/],
    [{ mood: "calm", file: "/tmp/song.mp3" }, /music has unknown field "file"/], [{ mood: "calm", key: "H" }, /music.key/],
    [{ mood: "calm", mode: "dorian" }, /music.mode/], [{ mood: "calm", tempo: 59 }, /music.tempo/], [{ mood: "calm", tempo: 100.5 }, /music.tempo/],
    [{ mood: "calm", progression: [] }, /music.progression must be an array of 1 to 8/], [{ mood: "calm", progression: Array(9).fill("I") }, /1 to 8/],
    [{ mood: "calm", progression: ["I", "bVII"] }, /music.progression\[1\]/], [{ mood: "calm", energy: ["loud"] }, /music.energy\[0\]/],
    [{ mood: "calm", energy: Array(41).fill("full") }, /music.energy must be an array of 1 to 40/], [{ mood: "calm", sfx: "yes" }, /music.sfx/],
  ]
  for (const [music, regex] of cases) assert.throws(() => validate({ music }), fails(regex))
  assert.equal(validate().music, undefined)
})

test("a music mood supplies the key, mode, tempo and progression the spec leaves out, with sound effects on", () => {
  assert.deepEqual(validate({ music: { mood: "cinematic" } }).music, { mood: "cinematic", key: "A", mode: "minor", tempo: 90, progression: ["i", "VI", "III", "VII"], energy: undefined, sfx: true })
  assert.deepEqual(validate({ music: { mood: "calm", key: "Eb", tempo: 70, progression: ["IV", "I"], sfx: false } }).music, { mood: "calm", key: "Eb", mode: "major", tempo: 70, progression: ["IV", "I"], energy: undefined, sfx: false })
})

test("music cues place cards, scenes and pointer actions in output time, and extra energies warn", () => {
  const spec = validate({ intro: card, outro: card, scenes: [{ from: { ms: 0 }, to: { ms: 4000 }, speed: 2 }], music: { mood: "upbeat", energy: ["build", "full"] } })
  const plan = composePlan(spec, source)
  assert.deepEqual(composeMusicCues(plan, source), {
    durationMs: 4000, intro: { start: 0, end: 1000 }, outro: { start: 3000, end: 4000 }, scenes: [{ start: 1000, end: 3000 }], clicks: [2000],
  })
  assert.deepEqual(plan.warnings, ["music.energy lists 2 energies for 1 scenes; the extra entries are ignored."])
})

test("the score renders the same audio every time, silent only where the cut ends", () => {
  const music = validate({ music: { mood: "upbeat" } }).music!
  const cues = { durationMs: 10_200, intro: { start: 0, end: 1500 }, outro: { start: 8700, end: 10_200 }, scenes: [{ start: 1500, end: 8700 }], clicks: [2500] }
  const first = renderComposeMusic(music, cues)
  assert.deepEqual(renderComposeMusic(music, cues).pcm, first.pcm)
  assert.equal(first.pcm.length, Math.ceil(10.2 * MUSIC_SAMPLE_RATE) * 2)
  // The 7.2 s between the first scene and the outro hold three bars at 100 BPM, within 10% of the asked 104.
  assert.ok(Math.abs(first.bpm - 100) < 1e-9)
  const level = (fromMs: number, toMs: number) => {
    let sum = 0
    const [a, b] = [fromMs, toMs].map((ms) => Math.floor((ms / 1000) * MUSIC_SAMPLE_RATE) * 2)
    for (let i = a; i < b; i++) sum += first.pcm[i]! ** 2
    return Math.sqrt(sum / (b - a))
  }
  assert.ok(level(300, 1400) > 300, "the intro pad is audible")
  assert.ok(level(4000, 8000) > level(300, 1400), "the scenes play louder than the intro swell")
  assert.ok(first.pcm.every((sample) => Math.abs(sample) <= 32_000))
  assert.ok(level(10_190, 10_200) < level(8800, 9200) / 10, "the end fades out")
})

test("titles use the body font in bold unless the theme sets a title font and weight", () => {
  const plain = validate({ theme: { font: "mono" } }).theme
  assert.deepEqual([plain.title_font, plain.title_weight], ["mono", "bold"])
  const brand = validate({ theme: { font: "sans", title_font: "serif", title_weight: "regular" } }).theme
  assert.deepEqual([brand.font, brand.title_font, brand.title_weight], ["sans", "serif", "regular"])
})

test("cards default to the title template, and a prompt card fits a sentence", () => {
  const spec = validate({ intro: card, outro: { ...card, template: "prompt", title: "x".repeat(140) } })
  assert.deepEqual([spec.intro?.template, spec.outro?.template, spec.outro?.title.length], ["title", "prompt", 140])
  const plan = composePlan(validate({ intro: { ...card, template: "kinetic" }, outro: { ...card, template: "end" } }), source)
  assert.deepEqual(plan.timeline.cards.map((c) => [c.kind, c.template]), [["intro", "kinetic"], ["outro", "end"]])
})

test("a logo is a size-bounded PNG or SVG, read as a data URL", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "compose-logo-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const write = async (name: string, data: string | Buffer) => { await writeFile(join(root, name), data); return join(root, name) }
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(16)])
  assert.match(await readComposeLogo(await write("logo.png", png)), /^data:image\/png;base64,/)
  for (const svg of ['<svg xmlns="http://www.w3.org/2000/svg"/>', '\uFEFF<?xml version="1.0"?>\n<!-- mark -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x">\n<svg viewBox="0 0 1 1"></svg>']) {
    assert.match(await readComposeLogo(await write("logo.svg", svg)), /^data:image\/svg\+xml;base64,/)
  }
  const refusals: Array<[string | Buffer, RegExp]> = [
    ["<html><svg/></html>", /PNG or SVG/], ['<!DOCTYPE svg [<!ENTITY x "y">]><svg/>', /PNG or SVG/],
    [Buffer.from([0xff, 0xd8, 0xff, 0xe0]), /PNG or SVG/], [Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff]), /PNG or SVG/],
    [Buffer.concat([png, Buffer.alloc(512 * 1024)]), /at most 512 KB/],
  ]
  for (const [data, message] of refusals) await assert.rejects(readComposeLogo(await write("bad", data)), fails(message, "invalid-input"))
  await assert.rejects(readComposeLogo(root), fails(/regular file/, "invalid-input"))
  await assert.rejects(readComposeLogo(join(root, "missing.png")), fails(/Could not open/, "invalid-input"))
})

test("the 64 KiB limit is measured in bytes before parsing", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "compose-spec-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const path = join(root, "spec.json")
  const json = JSON.stringify({ schema, output })
  await writeFile(path, json.padEnd(65536))
  assert.equal((await readVideoComposeSpec(path)).schema, schema)
  await writeFile(path, json.padEnd(65537))
  await assert.rejects(readVideoComposeSpec(path), fails(/at most 64 KB/))
  await writeFile(path, "null,")
  await assert.rejects(readVideoComposeSpec(path), fails(/valid UTF-8 JSON/))
})

test("source times and inclusive step ends resolve into frame-quantized output ranges", () => {
  const plan = composePlan(validate({ intro: card, outro: card, scenes: [
    { ...scene, caption: "Compare", speed: 2, zoom: { to: "pointer", scale: 2 } },
    { from: { ms: 1500 }, to: { ms: 4000 } },
  ], idle: { speedup: 4, min_gap_ms: 700 } }), source)
  assert.deepEqual(plan.timeline.scenes[0], {
    index: 0, source: { start_ms: 0, end_ms: 3000 }, output: { start_ms: 1000, end_ms: 2133.333 },
    caption: { text: "Compare", output: { start_ms: 1000, end_ms: 2133.333 } },
  })
  assert.deepEqual(plan.timeline.scenes[1].transition_in, { start_ms: 1833.333, end_ms: 2133.333 })
  assert.deepEqual(plan.timeline.cards.map(({ output }) => output), [{ start_ms: 0, end_ms: 1000 }, { start_ms: 3600, end_ms: 4600 }])
  assert.equal(plan.timeline.duration_ms, 4600)
  assert.deepEqual(plan.scenes[0].zoom, { x: 1199 / 1200, y: 0, scale: 2, start: 625, end: 1125, lead: 600, tail: 0 })
  assert.equal(composePlan(validate(), source).timeline.duration_ms, 4000)
  assert.equal(composePlan(validate({ transitions: "cut", scenes: [scene, scene] }), source).timeline.duration_ms, 6000)
  assert.throws(() => composePlan(validate({ scenes: [{ ...scene, to: { step: 2 } }] }), source), fails(/does not exist/))
  assert.throws(() => composePlan(validate({ scenes: [{ ...scene, to: { ms: 4001 } }] }), source), fails(/exceeds the source duration/))
  assert.throws(() => composePlan(validate({ scenes: [{ ...scene, from: { ms: 3000 } }] }), source), fails(/must be after from/))
})

test("dimensions, duration, and timeline bounds are checked before rendering", () => {
  assert.throws(() => composePlan(validate({ output: { ...output, aspect: "9:16" } }), source), fails(/3840×2160/))
  assert.throws(() => composePlan(validate({ output: { ...output, width: 480 }, frame: { style: "plain", padding: 512 } }), source), fails(/frame.padding leaves no room/))
  assert.equal(composePlan(validate({ output: { ...output, width: 3840 } }), source).height, 2160)
  assert.equal(composePlan(validate(), { ...source, durationMs: 180_000 }).timeline.duration_ms, 180_000)
  assert.throws(() => composePlan(validate(), { ...source, durationMs: 180_100 }), fails(/180 s limit/))
  const video = { ...source, truncated: true }
  const recording = { schema: "wp-codebox/browser-session-video-timeline/v1", video, steps: [{ startMs: 0, endMs: 1000, pointer: { video_x: 7, video_y: 9 } }] }
  assert.deepEqual(readComposeSource(recording).steps[0].pointer, { x: 7, y: 9 })
  assert.throws(() => readComposeSource({ ...recording, steps: [{ startMs: 10, endMs: 5 }] }), fails(/step 0/, "invalid-input"))
  assert.throws(() => readComposeSource({ ...recording, steps: [{ startMs: 0, endMs: 1, pointer: null }] }), fails(/pointer/, "invalid-input"))
  assert.deepEqual(composePlan(validate({ scenes: [{ from: { ms: 1000 }, to: { ms: 1800 }, zoom: { to: "pointer", scale: 2 } }] }), { ...source, truncated: true }).warnings,
    ["The source recording was truncated.", "Scene 1: zoom skipped because no step has a recorded pointer."])
})

test("idle gaps use the union of running steps, then multiply base speed by idle speedup", () => {
  const gaps = idleGaps(500, 4000, [...source.steps, { startMs: 750, endMs: 1500 }], 700)
  assert.deepEqual(gaps, [[2500, 3500]])
  assert.deepEqual(idleGaps(500, 4000, source.steps, 700), [[500, 1500], [2500, 3500]])
  assert.equal(retimedMs(3000, { speed: 2, speedups: [4], gaps }), 1312.5)
  assert.deepEqual(idleGaps(500, 1500, [], 1000), [[0, 1000]])
})

test("a waitFor step is idle, and max_gap_ms caps how long any gap lasts on screen", () => {
  const steps = [{ startMs: 0, endMs: 500 }, { startMs: 500, endMs: 10_500, wait: true }, { startMs: 10_500, endMs: 11_000 }]
  assert.deepEqual(idleGaps(0, 11_000, steps, 700), [[500, 10_500]])
  assert.deepEqual(gapSpeedups([[0, 1000], [2000, 12_000]], 3, 1, 1000), [3, 10])
  assert.deepEqual(gapSpeedups([[2000, 12_000]], 3, 2, 1000), [5])
  assert.deepEqual(gapSpeedups([[2000, 12_000]], 3, 1), [3])
  const recording = { width: 1200, height: 800, durationMs: 11_000, truncated: false, steps }
  const plan = composePlan(validate({ idle: { speedup: 3, min_gap_ms: 700, max_gap_ms: 1000 } }), recording)
  assert.equal(plan.timeline.duration_ms, 2000)
  assert.equal(composePlan(validate({ idle: { speedup: 3, min_gap_ms: 700 } }), recording).timeline.duration_ms, 4333.333)
  const graph = sceneFilter(plan, plan.scenes[0], false, true)
  assert.match(graph, /setpts='\(\(T-0\.000000000\)-\(clip\(\(T-0\.000000000\)-0\.500000000,0,10\.000000000\)\*0\.9\)\)\/1\/TB'/)
  const recorded = { schema: "wp-codebox/browser-session-video-timeline/v1", video: recording, steps: [{ kind: "waitFor", startMs: 0, endMs: 9 }, { kind: "click", startMs: 9, endMs: 10 }] }
  assert.deepEqual(readComposeSource(recorded).steps, [{ startMs: 0, endMs: 9, wait: true }, { startMs: 9, endMs: 10 }])
})

test("a follow zoom holds its scale and pans to each action outside the middle of the view, arriving as it starts", () => {
  const recording = {
    width: 1000, height: 1000, durationMs: 4000, truncated: false,
    steps: [
      { startMs: 0, endMs: 100, pointer: { x: 100, y: 200 } }, { startMs: 300, endMs: 400, pointer: { x: 900, y: 200 } },
      { startMs: 1000, endMs: 1100, pointer: { x: 650, y: 380 } }, { startMs: 2000, endMs: 2100, pointer: { x: 900, y: 800 } }, { startMs: 2500, endMs: 3000 },
    ],
  }
  const plan = composePlan(validate({ scenes: [{ from: { ms: 0 }, to: { ms: 4000 }, zoom: { to: "follow", scale: 2 } }] }), recording)
  // Centres clamp to 0.25-0.75 at 2x; the action at (650, 380) sits within 0.15 of the view's centre, so the camera holds.
  assert.deepEqual(plan.scenes[0].follow, { scale: 2, lead: 600, targets: [{ x: 0.25, y: 0.25, at: 0, pan: 0 }, { x: 0.75, y: 0.25, at: 300, pan: 300 }, { x: 0.75, y: 0.75, at: 2000, pan: 700 }] })
  assert.equal(plan.scenes[0].zoom, undefined)
  const graph = sceneFilter(plan, plan.scenes[0], false, true)
  assert.match(graph, /zoompan=z='1\+1\*\(clip\(on\*33\.333333333333336\/600,0,1\)/)
  // x moves once, y once; a target on the same axis value adds nothing.
  assert.match(graph, /x='clip\(iw\*\(\(0\.25\+0\.5\*\(clip\(\(on\*33\.333333333333336-0\)\/300,0,1\)[^']*\)\)-0\.5\/zoom\),0,iw-iw\/zoom\)'/)
  assert.match(graph, /y='clip\(ih\*\(\(0\.25\+0\.5\*\(clip\(\(on\*33\.333333333333336-1300\)\/700,0,1\)/)
  const cut = sceneFilter(plan, plan.scenes[0], false, false)
  assert.match(cut, /zoompan=z='1\+1\*1'/)
  assert.match(cut, /\+0\.5\*gte\(on\*33\.333333333333336,300\)/)
  const many = { ...recording, steps: Array.from({ length: MAX_FOLLOW_TARGETS + 1 }, (_, i) => ({ startMs: i * 50, endMs: i * 50 + 10, pointer: { x: i % 2 ? 1000 : 0, y: 0 } })) }
  const capped = composePlan(validate({ scenes: [{ from: { ms: 0 }, to: { ms: 4000 }, zoom: { to: "follow", scale: 2 } }] }), many)
  assert.equal(capped.scenes[0].follow?.targets.length, MAX_FOLLOW_TARGETS)
  assert.deepEqual(capped.warnings, [`Scene 1: the camera follows only the first ${MAX_FOLLOW_TARGETS} actions.`])
  const none = composePlan(validate({ scenes: [{ from: { ms: 2500 }, to: { ms: 3000 }, zoom: { to: "follow", scale: 2 } }] }), recording)
  assert.deepEqual([none.scenes[0].follow, none.warnings], [undefined, ["Scene 1: zoom skipped because no step has a recorded pointer."]])
})

test("zoom easing clamps progress and the filter clamps its crop; text never reaches filters", () => {
  assert.deepEqual([-1, 0.25, 0.5, 0.75, 2].map(cubicEase), [0, 0.15625, 0.5, 0.84375, 1])
  assert.equal(zoomCropExpression("iw", 0), "clip(iw*(0-0.5/zoom),0,iw-iw/zoom)")
  const text = `<script>fetch('https://example.test')</script> [v];drawtext=text='%{evil}':fontfile=/private`
  const spec = validate({ frame: { url: text.slice(0, 80) }, intro: { ...card, title: text.slice(0, 60) }, scenes: [{ ...scene, caption: text, zoom: { to: { x: 9999, y: 0 }, scale: 3 } }] })
  const plan = composePlan(spec, source)
  assert.equal(plan.scenes[0].zoom?.x, 1)
  const graph = [sceneFilter(plan, plan.scenes[0], true, true), cardFilter(plan), joinFilter(plan)].join("\n")
  assert.match(graph, /clip\(iw\*\(1-0\.5\/zoom\),0,iw-iw\/zoom\)/)
  assert.doesNotMatch(graph, /<script>|https:|drawtext|%\{evil\}|\/private/)
})

test("captions sit under the framed page when the canvas has room, otherwise over the page bottom", () => {
  const wide = composePlan(validate({ frame: { style: "browser" } }), source)
  const tall = composePlan(validate({ output: { aspect: "9:16", width: 1080, fps: 30 }, frame: { style: "browser" } }), source)
  const below = tall.window.y + tall.window.h + Math.round(1080 * 0.04)
  assert.equal(captionY(tall), `if(gte(H-${Math.round(1920 * 0.04)}-h,${below}),${below},H-h-H*0.07)`)
  assert.ok(below < 1920 * 0.8, "a portrait canvas leaves room under the page")
  const wideBelow = wide.window.y + wide.window.h + Math.round(1080 * 0.04)
  assert.ok(1080 - Math.round(1080 * 0.04) - 60 < wideBelow, "a landscape caption of any real height falls back over the page")
  assert.match(sceneFilter(tall, tall.scenes[0], true, true), new RegExp(`y='if\\(gte\\(H-77-h,${below}\\)`))
})

test("a frame host follows the recording's navigations into each scene's address bar", () => {
  assert.equal(frameAddress("wordpress.com", "/pricing/?ref=ad#plans"), "wordpress.com/pricing")
  assert.equal(frameAddress("wordpress.com", "/"), "wordpress.com")
  assert.equal(frameAddress("example.com", `/${"x".repeat(100)}`), `example.com/${"x".repeat(67)}…`)
  const timeline = {
    schema: "wp-codebox/browser-session-video-timeline/v1",
    video: { width: 1200, height: 800, durationMs: 4000 },
    steps: source.steps.map(({ pointer, ...step }) => ({ ...step, ...(pointer && { pointer: { video_x: pointer.x, video_y: pointer.y } }) })),
    navigations: [{ atMs: 0, path: "/themes/" }, { atMs: "1", path: "/bad" }, { atMs: 900, path: "no-slash" }, { atMs: 1500, path: "/pricing/?plan=1" }, { atMs: 9999, path: "/late" }],
  }
  const read = readComposeSource(timeline)
  assert.deepEqual(read.navigations, [{ atMs: 0, path: "/themes/" }, { atMs: 1500, path: "/pricing/?plan=1" }], "malformed or out-of-range entries are skipped")
  const browser = { style: "browser", host: "wordpress.com" }
  const plan = composePlan(validate({ frame: browser, scenes: [{ from: { ms: 0 }, to: { ms: 1000 } }, { from: { ms: 1000 }, to: { ms: 3000 } }] }), read)
  assert.deepEqual(plan.addresses, ["wordpress.com", "wordpress.com/themes", "wordpress.com/pricing"])
  assert.deepEqual(plan.scenes.map((scene) => scene.chrome), [[{ frame: 0, address: 1 }], [{ frame: 0, address: 1 }, { frame: 15, address: 2 }]])
  assert.deepEqual(plan.timeline.scenes[1].addresses, [ // after the 300 ms crossfade
    { output_ms: 700, address: "wordpress.com/themes" }, { output_ms: 1200, address: "wordpress.com/pricing" }])
  const graph = sceneFilter(plan, plan.scenes[1], true, true)
  assert.match(graph, /\[chrome0\]\[1:v\]overlay=format=yuv444:enable='between\(n,0,14\)'\[chrome1\]/)
  assert.match(graph, /\[chrome1\]\[2:v\]overlay=format=yuv444:enable='between\(n,15,59\)'\[framed\]/)
  assert.match(graph, /\[3:v\]format=rgba/, "the caption follows the chrome plates")
  assert.doesNotMatch(sceneFilter(plan, plan.scenes[0], false, true), /enable=/, "one address needs no switching")

  const fixed = composePlan(validate({ frame: { style: "browser", url: "wordpress.com/fixed" } }), read)
  assert.deepEqual([fixed.addresses, fixed.scenes[0].chrome, "addresses" in fixed.timeline.scenes[0]], [["wordpress.com/fixed"], [{ frame: 0, address: 0 }], false])
  const plain = composePlan(validate({ frame: { style: "plain", host: "wordpress.com" } }), read)
  assert.deepEqual(plain.scenes[0].chrome, [{ frame: 0, address: 0 }], "only a browser frame shows an address")

  const busy = readComposeSource({ ...timeline, navigations: Array.from({ length: 20 }, (_, i) => ({ atMs: 100 + i * 150, path: `/page-${i}` })) })
  const capped = composePlan(validate({ frame: browser }), busy)
  assert.equal(capped.scenes[0].chrome.length, MAX_SCENE_ADDRESSES)
  assert.match(capped.warnings.join(), /first 8 pages/)
})
