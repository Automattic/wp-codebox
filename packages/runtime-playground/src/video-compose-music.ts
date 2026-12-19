// Scores a composed video from data: mood, key, tempo, a chord progression and an energy per scene. Every sound is
// synthesized here, so nothing is licensed or read from disk, and the same spec and timeline give the same audio.
import { writeFile } from "node:fs/promises"
import { MUSIC_KEYS, type MusicEnergy, type MusicMood } from "./video-compose-music-choices.js"
import type { VideoComposeSpec } from "./video-compose-spec.js"

export const MUSIC_SAMPLE_RATE = 44_100
export type VideoComposeMusic = NonNullable<VideoComposeSpec["music"]>

/** Where the cut's parts sit, in output milliseconds: the music follows them. */
export interface MusicCues {
  durationMs: number
  intro?: { start: number; end: number }
  outro?: { start: number; end: number }
  scenes: Array<{ start: number; end: number }>
  /** Output times of the take's clicks, for soft ticks. */
  clicks: number[]
}

type Layers = { pad: number; keys: number; pluck: number; bass: number; kick: number; hat: number; clap: number }
const LAYERS: Record<MusicEnergy | "intro" | "resolve", Layers> = {
  intro: { pad: 1, keys: 0, pluck: 0, bass: 0, kick: 0, hat: 0, clap: 0 },
  calm: { pad: 1, keys: 1, pluck: 0, bass: 1, kick: 0, hat: 0, clap: 0 },
  build: { pad: 1, keys: 1, pluck: 1, bass: 1, kick: 0, hat: 1, clap: 0 },
  full: { pad: 1, keys: 1, pluck: 1, bass: 1, kick: 1, hat: 1, clap: 1 },
  resolve: { pad: 1, keys: 1, pluck: 0, bass: 1, kick: 0, hat: 0, clap: 0 },
}
const MOOD_SOUND: Record<MusicMood, { cutoff: number; sixteenths: boolean }> = {
  upbeat: { cutoff: 2400, sixteenths: true },
  calm: { cutoff: 1400, sixteenths: false },
  cinematic: { cutoff: 1100, sixteenths: false },
}
/** The energy of each moment of the scenes when the spec gives none: a rise across the cut. */
function autoEnergy(mood: MusicMood, progress: number): MusicEnergy {
  if (mood === "upbeat") return progress < 0.35 ? "build" : "full"
  if (mood === "calm") return progress < 0.5 ? "calm" : "build"
  return progress < 0.3 ? "calm" : progress < 0.65 ? "build" : "full"
}

const SCALES = { major: [0, 2, 4, 5, 7, 9, 11], minor: [0, 2, 3, 5, 7, 8, 10] }
const DEGREES: Record<string, number> = { i: 0, ii: 1, iii: 2, iv: 3, v: 4, vi: 5, vii: 6 }
const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12)

class Biquad {
  private b0 = 0; private b1 = 0; private b2 = 0; private a1 = 0; private a2 = 0
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0
  constructor(type: "lp" | "hp" | "bp", frequency: number, q = 0.707) { this.set(type, frequency, q) }
  set(type: "lp" | "hp" | "bp", frequency: number, q: number) {
    const w = (2 * Math.PI * Math.min(frequency, MUSIC_SAMPLE_RATE * 0.45)) / MUSIC_SAMPLE_RATE
    const alpha = Math.sin(w) / (2 * q), cos = Math.cos(w), a0 = 1 + alpha
    const [b0, b1, b2] = type === "lp" ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2] : type === "hp" ? [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2] : [alpha, 0, -alpha]
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0; this.a1 = (-2 * cos) / a0; this.a2 = (1 - alpha) / a0
  }
  run(x: number) {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y
    return y
  }
}

const envelope = (t: number, attack: number, decay: number, sustain: number, length: number, release: number) => {
  if (t < 0) return 0
  let v = t < attack ? t / attack : sustain + (1 - sustain) * Math.exp(-(t - attack) / decay)
  if (t > length) v *= Math.max(0, 1 - (t - length) / release)
  return v
}
const pan = (position: number): [number, number] => [Math.cos(((position + 1) * Math.PI) / 4), Math.sin(((position + 1) * Math.PI) / 4)]

/** Renders the score to 16-bit stereo PCM at MUSIC_SAMPLE_RATE, peak-normalized; loudness is set when it is muxed. */
export function renderComposeMusic(music: VideoComposeMusic, cues: MusicCues): { pcm: Int16Array; bpm: number } {
  const SR = MUSIC_SAMPLE_RATE
  const total = Math.max(1, Math.ceil((cues.durationMs / 1000) * SR))
  let seed = 0x2545f491
  const noise = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return ((seed >>> 0) / 4294967296) * 2 - 1 }
  // Five buses: the dry mix, what the kick ducks, and a mono reverb send.
  const dryL = new Float32Array(total), dryR = new Float32Array(total)
  const duckL = new Float32Array(total), duckR = new Float32Array(total)
  const send = new Float32Array(total)
  const put = (bufL: Float32Array, bufR: Float32Array, i: number, l: number, r: number) => { if (i >= 0 && i < total) { bufL[i] += l; bufR[i] += r } }
  const toSend = (i: number, v: number) => { if (i >= 0 && i < total) send[i] += v }

  const sound = MOOD_SOUND[music.mood]
  const scale = SCALES[music.mode]
  const tonic = 48 + MUSIC_KEYS.indexOf(music.key)
  const chord = (numeral: string) => {
    const degree = DEGREES[numeral.toLowerCase()]!
    const tone = (k: number) => { const d = degree + k; return tonic + scale[d % 7]! + 12 * Math.floor(d / 7) }
    return { root: tone(0), pitches: [tone(0), tone(2), tone(4), tone(8)].map((m) => m % 12) }
  }
  let last: number[] | undefined
  // The closest inversion of 1-3-5-9 to the last chord, from A3 up: smooth voice leading.
  const voice = (pitches: number[]) => {
    let best: number[] = [], cost = Infinity
    for (let inversion = 0; inversion < 4; inversion++) {
      const notes: number[] = []
      let floor = 57
      for (let k = 0; k < 4; k++) { let m = pitches[(inversion + k) % 4]!; while (m < floor) m += 12; notes.push(m); floor = m + 1 }
      const c = last ? notes.reduce((sum, m, k) => sum + Math.abs(m - last![k]!), 0) : Math.abs(notes[0]! - 60)
      if (c < cost) { cost = c; best = notes }
    }
    last = best
    return best
  }

  // Tempo fit: the first scene and the outro start on bar lines, within 10% of the asked tempo.
  const metStart = (cues.scenes[0]?.start ?? 0) / 1000
  const resolveAt = (cues.outro?.start ?? cues.durationMs) / 1000
  let bpm = music.tempo
  const span = resolveAt - metStart
  const bars = Math.max(1, Math.round((span * music.tempo) / 240))
  if (span > 0 && Math.abs((bars * 240) / span / music.tempo - 1) <= 0.1) bpm = (bars * 240) / span
  const beat = 60 / bpm, bar = beat * 4
  // Without a fit, the last bar runs past the outro under its pad swell rather than leaving a gap.
  const barCount = span > 0 ? Math.max(1, Math.ceil(span / bar - 0.01)) : 0
  const energyAt = (t: number): MusicEnergy => {
    const ms = t * 1000
    const index = cues.scenes.findIndex((scene) => ms >= scene.start - 1 && ms < scene.end)
    const chosen = index >= 0 ? music.energy?.[index] : undefined
    return chosen ?? autoEnergy(music.mood, span > 0 ? (t - metStart) / span : 0)
  }

  const pad = (notes: number[], t0: number, length: number, gain: number) => {
    const n0 = Math.floor(t0 * SR), n = Math.floor((length + 1.6) * SR)
    const lpL = new Biquad("lp", sound.cutoff, 0.6), lpR = new Biquad("lp", sound.cutoff, 0.6)
    const voices = notes.flatMap((m, k) => [-9, 0, 9].map((cents, j) => ({ step: (hz(m) * 2 ** (cents / 1200)) / SR, phase: (k * 0.37 + j * 0.21) % 1, side: j - 1 })))
    for (let i = 0; i < n && n0 + i < total; i++) {
      const e = (envelope(i / SR, 1.2, 1, 1, length, 1.5) * gain) / voices.length
      let l = 0, r = 0
      for (const v of voices) { v.phase = (v.phase + v.step) % 1; const s = 2 * v.phase - 1; l += s * (1 - v.side * 0.6); r += s * (1 + v.side * 0.6) }
      const L = lpL.run(l * e), R = lpR.run(r * e)
      put(duckL, duckR, n0 + i, L * 0.7, R * 0.7); toSend(n0 + i, (L + R) * 0.25)
    }
  }
  const keys = (midi: number, t0: number, gain: number, position: number) => { // FM electric piano
    const n0 = Math.floor(t0 * SR), n = Math.floor(2.6 * SR), f = hz(midi), [pl, pr] = pan(position)
    for (let i = 0; i < n && n0 + i < total; i++) {
      const t = i / SR, phase = 2 * Math.PI * f * t
      const s = Math.sin(phase + (0.25 + 2.2 * Math.exp(-t / 0.35)) * Math.sin(phase) + 0.6 * Math.exp(-t / 0.03) * Math.sin(14 * phase))
      const a = (t < 0.004 ? t / 0.004 : 1) * Math.exp(-t / 1.1) * gain
      put(dryL, dryR, n0 + i, s * a * pl, s * a * pr); toSend(n0 + i, s * a * 0.35)
    }
  }
  const pluck = (midi: number, t0: number, gain: number, position: number) => { // Karplus-Strong, with a ping-pong echo
    const period = Math.max(2, Math.round(SR / hz(midi))), ring = new Float32Array(period), [pl, pr] = pan(position)
    for (let k = 0; k < period; k++) ring[k] = noise() * 0.8
    const n0 = Math.floor(t0 * SR), n = Math.floor(0.9 * SR), lp = new Biquad("lp", 3800), echo = Math.floor(beat * 0.75 * SR)
    for (let i = 0, p = 0; i < n; i++) {
      const current = ring[p]!
      ring[p] = 0.5 * (current + ring[(p + 1) % period]!) * 0.994
      p = (p + 1) % period
      const s = lp.run(current) * gain * Math.min(1, (n - i) / 2000)
      put(duckL, duckR, n0 + i, s * pl, s * pr); toSend(n0 + i, s * 0.3)
      put(duckL, duckR, n0 + i + echo, s * 0.28 * pr, s * 0.28 * pl)
      put(duckL, duckR, n0 + i + 2 * echo, s * 0.12 * pl, s * 0.12 * pr)
    }
  }
  const bass = (midi: number, t0: number, length: number, gain: number) => {
    const n0 = Math.floor(t0 * SR), n = Math.floor((length + 0.08) * SR), f = hz(midi), lp = new Biquad("lp", 900)
    for (let i = 0; i < n && n0 + i < total; i++) {
      const t = i / SR, phase = 2 * Math.PI * f * t
      const s = lp.run(Math.tanh((Math.sin(phase) + 0.3 * Math.sin(2 * phase) + 0.12 * Math.sin(3 * phase)) * 1.4) * envelope(t, 0.006, 0.6, 0.6, length, 0.06) * gain)
      put(duckL, duckR, n0 + i, s, s)
    }
  }
  const kicks: number[] = []
  const kick = (t0: number, gain: number) => {
    kicks.push(Math.floor(t0 * SR))
    const n0 = Math.floor(t0 * SR), n = Math.floor(0.45 * SR)
    for (let i = 0, phase = 0; i < n; i++) {
      const t = i / SR
      phase += (45 + 110 * Math.exp(-t / 0.03)) / SR
      const s = (Math.sin(2 * Math.PI * phase) * Math.exp(-t / 0.16) + 0.25 * noise() * Math.exp(-t / 0.003)) * gain
      put(dryL, dryR, n0 + i, s, s)
    }
  }
  const hat = (t0: number, gain: number, position: number) => {
    const n0 = Math.floor(t0 * SR), n = Math.floor(0.08 * SR), hp = new Biquad("hp", 7500), [pl, pr] = pan(position)
    for (let i = 0; i < n; i++) { const s = hp.run(noise()) * Math.exp(-i / SR / 0.018) * gain; put(dryL, dryR, n0 + i, s * pl, s * pr) }
  }
  const clap = (t0: number, gain: number) => {
    const n0 = Math.floor(t0 * SR), n = Math.floor(0.3 * SR), bp = new Biquad("bp", 1400, 1.2)
    for (let i = 0; i < n; i++) {
      const t = i / SR
      const s = bp.run(noise()) * (t < 0.03 ? Math.exp(-(t % 0.01) / 0.003) : Math.exp(-(t - 0.03) / 0.08)) * gain * 2.2
      put(dryL, dryR, n0 + i, s, s); toSend(n0 + i, s * 0.4)
    }
  }
  const whoosh = (end: number, gain: number) => { // a noise sweep that swells into a cut
    const length = 0.7, n0 = Math.floor((end - length) * SR), n = Math.floor((length + 0.35) * SR)
    const bpL = new Biquad("bp", 400, 0.9), bpR = new Biquad("bp", 400, 0.9)
    for (let i = 0; i < n; i++) {
      const t = i / SR, x = Math.min(1, t / length)
      if (i % 32 === 0) { const f = 300 * 2 ** (x * 3.6); bpL.set("bp", f, 0.9); bpR.set("bp", f * 1.05, 0.9) }
      const a = (t < length ? x * x : Math.exp(-(t - length) / 0.08)) * gain * 2, [pl, pr] = pan(-0.7 + 1.4 * x)
      put(dryL, dryR, n0 + i, bpL.run(noise()) * a * pl, bpR.run(noise()) * a * pr)
    }
  }
  const chime = (t0: number, notes: number[], gain: number) => { // an FM bell arpeggio
    notes.forEach((midi, k) => {
      const n0 = Math.floor((t0 + k * 0.09) * SR), n = Math.floor(3 * SR), f = hz(midi), [pl, pr] = pan(-0.4 + k * 0.4)
      for (let i = 0; i < n && n0 + i < total; i++) {
        const t = i / SR
        const s = Math.sin(2 * Math.PI * f * t + 1.8 * Math.exp(-t / 0.5) * Math.sin(2 * Math.PI * f * 3.5 * t)) * Math.exp(-t / 1.2) * (t < 0.002 ? t / 0.002 : 1) * gain
        put(dryL, dryR, n0 + i, s * pl, s * pr); toSend(n0 + i, s * 0.6)
      }
    })
  }
  const tick = (t0: number, gain: number) => { // a soft UI click
    const n0 = Math.floor(t0 * SR), n = Math.floor(0.05 * SR), bp = new Biquad("bp", 3200, 2)
    for (let i = 0; i < n; i++) {
      const t = i / SR, s = (bp.run(noise()) * 1.5 + Math.sin(2 * Math.PI * 1800 * t) * 0.4) * Math.exp(-t / 0.008) * gain
      put(dryL, dryR, n0 + i, s, s)
    }
  }

  // Arrange: a swell under the intro, the progression bar by bar under the scenes, the tonic under the outro.
  const progression = music.progression.map(chord)
  const at = (b: number) => progression[b % progression.length]!
  if (metStart > 0) {
    const v = voice(at(0).pitches)
    pad(v, 0, metStart, 0.55)
    keys(v[0]! + 12, 0.15, 0.07, 0.3)
    if (metStart > 1.2) keys(v[2]! + 12, 1.1, 0.06, -0.3)
  }
  for (let b = 0; b < barCount; b++) {
    const t = metStart + b * bar, layers = LAYERS[energyAt(t + 0.01)], c = at(b), v = voice(c.pitches)
    if (layers.pad) pad(v, t, bar, 0.42)
    if (layers.keys) { keys(v[0]! + 12, t, 0.08, -0.3); keys(v[2]! + 12, t + beat * 1.5, 0.065, 0.3); keys(v[1]! + 12, t + beat * 2.5, 0.06, 0) }
    if (layers.bass) { const r = c.root - 12; bass(r, t, beat * 1.4, 0.15); bass(r, t + beat * 1.5, beat * 0.4, 0.1); bass(r, t + beat * 2, beat * 1.8, 0.13) }
    if (layers.pluck) {
      const arp = [0, 1, 2, 3, 2, 1, 0, 1].map((k) => v[k]! + 12)
      const step = sound.sixteenths ? beat / 4 : beat / 2
      for (let k = 0; k < Math.round(bar / step); k++) pluck(arp[k % arp.length]!, t + k * step, 0.11 * (k % 4 === 0 ? 1 : 0.7), k % 2 ? 0.45 : -0.45)
    }
    for (let q = 0; q < 4; q++) {
      if (layers.kick) kick(t + q * beat, 0.3)
      if (layers.hat) { hat(t + q * beat + beat / 2, 0.16, 0.3); hat(t + q * beat + beat / 4, 0.05, -0.3); hat(t + q * beat + (3 * beat) / 4, 0.05, -0.3) }
      if (layers.clap && (q === 1 || q === 3)) clap(t + q * beat, 0.1)
    }
  }
  if (resolveAt < cues.durationMs / 1000) {
    const home = progression[0]!, v = voice(home.pitches)
    pad(v, resolveAt, cues.durationMs / 1000 - resolveAt, 0.45)
    keys(v[0]! + 12, resolveAt, 0.07, -0.3); keys(v[1]! + 12, resolveAt + 0.06, 0.06, 0); keys(v[2]! + 12, resolveAt + 0.12, 0.06, 0.3)
    bass(home.root - 12, resolveAt, 1.8, 0.14)
  }
  if (music.sfx) {
    const cuts = [...cues.scenes.map((scene) => scene.start), ...(cues.outro ? [cues.outro.start] : [])].filter((ms) => ms > 400)
    for (const ms of cuts) whoosh(ms / 1000, 0.22)
    if (cues.outro) chime(cues.outro.start / 1000 + 0.12, [tonic + 24, tonic + 24 + scale[4]!, tonic + 36], 0.08)
    for (const ms of cues.clicks) tick(ms / 1000, 0.05)
  }

  // Mix: the kick ducks the pad, bass and plucks; a Freeverb-style reverb; a fade at the end; peak normalization.
  kicks.sort((a, b) => a - b)
  const pump = Math.floor(beat * SR), release = beat * 0.25 * SR
  const combs = [1557, 1617, 1491, 1422, 1277, 1356, 1188, 1116].map((d) => Math.round((d * SR) / 44_100))
  const allpasses = [225, 556, 441, 341]
  for (const [channel, out] of [[0, dryL], [1, dryR]] as const) {
    const spread = channel ? 23 : 0
    const comb = combs.map((d) => ({ buffer: new Float32Array(d + spread), p: 0, store: 0 }))
    const allpass = allpasses.map((d) => ({ buffer: new Float32Array(d + spread), p: 0 }))
    const pre = Math.floor(0.02 * SR)
    let k = 0
    for (let i = 0; i < total; i++) {
      while (k + 1 < kicks.length && kicks[k + 1]! <= i) k++
      const since = kicks.length && kicks[k]! <= i ? i - kicks[k]! : Infinity
      const duck = since < pump ? 1 - 0.55 * Math.exp(-since / release) : 1
      const x = (i >= pre ? send[i - pre]! : 0) * 0.015
      let y = 0
      for (const c of comb) { const o = c.buffer[c.p]!; c.store = o * 0.8 + c.store * 0.2; c.buffer[c.p] = x + c.store * 0.86; c.p = (c.p + 1) % c.buffer.length; y += o }
      for (const a of allpass) { const o = a.buffer[a.p]!; const v = -y + o; a.buffer[a.p] = y + o * 0.5; a.p = (a.p + 1) % a.buffer.length; y = v }
      out[i] = out[i]! + (channel ? duckR : duckL)[i]! * duck + y * 0.9
    }
  }
  const fade = Math.min(1.4 * SR, total)
  let peak = 1e-6
  for (let i = 0; i < total; i++) {
    const f = i > total - fade ? (total - i) / fade : 1
    dryL[i] = dryL[i]! * f; dryR[i] = dryR[i]! * f
    peak = Math.max(peak, Math.abs(dryL[i]!), Math.abs(dryR[i]!))
  }
  const gain = 0.89 / peak
  const pcm = new Int16Array(total * 2)
  for (let i = 0; i < total; i++) {
    pcm[2 * i] = Math.round(Math.tanh(dryL[i]! * gain * 1.1) * 32000)
    pcm[2 * i + 1] = Math.round(Math.tanh(dryR[i]! * gain * 1.1) * 32000)
  }
  return { pcm, bpm }
}

/** Writes 16-bit stereo PCM as a WAV file. */
export async function writeMusicWav(path: string, pcm: Int16Array) {
  const header = Buffer.alloc(44)
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.byteLength, 4); header.write("WAVEfmt ", 8)
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(2, 22); header.writeUInt32LE(MUSIC_SAMPLE_RATE, 24)
  header.writeUInt32LE(MUSIC_SAMPLE_RATE * 4, 28); header.writeUInt16LE(4, 32); header.writeUInt16LE(16, 34); header.write("data", 36); header.writeUInt32LE(pcm.byteLength, 40)
  await writeFile(path, Buffer.concat([header, Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength)]))
}
