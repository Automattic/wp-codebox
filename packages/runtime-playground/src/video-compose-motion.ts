import type { ComposePlan, ComposeScene } from "./video-compose-plan.js"
import { cubicEaseExpression, zoomCropExpression } from "./video-compose-plan.js"

export const seconds = (ms: number) => (ms / 1000).toFixed(9)

// Only validated numeric geometry/timing and fixed filter syntax enter these graphs.
export function sceneFilter(plan: ComposePlan, scene: ComposeScene, caption: boolean, smooth: boolean, seek = 0): string {
  const { fps, width, height, window } = plan
  const { timing, frames, zoom, follow } = scene
  const local = `(T-${seconds(scene.from - seek)})`
  const reductions = timing.gaps.flatMap(([a, b], i) => timing.speedups[i] === 1 ? [] : [`clip(${local}-${seconds(a)},0,${seconds(b - a)})*${1 - 1 / timing.speedups[i]}`])
  const clock = reductions.length ? `${local}-(${reductions.join("+")})` : local
  const video = [
    // Keep a preceding 25 fps frame for sub-frame starts, but anchor the clock to the authored cut.
    `trim=start=${seconds(Math.max(0, scene.from - seek - 40))}:end=${seconds(scene.to - seek)}`,
    "settb=AVTB", `setpts='(${clock})/${timing.speed}/TB'`, `fps=${fps}:start_time=0:eof_action=pass`,
    "tpad=stop_mode=clone:stop=-1", `trim=end_frame=${frames}`,
  ]
  // Supersample the zoompan input so its integer crop grid doesn't show visible steps.
  const supersample = Math.min(4, 8192 / Math.max(window.w, window.h))
  if (follow) {
    const t = `on*${1000 / fps}`
    const amount = smooth && follow.lead ? cubicEaseExpression(`${t}/${follow.lead}`) : "1"
    // The focus starts on the first action and eases to each next one, arriving as that action starts.
    const focus = (axis: "x" | "y") => follow.targets.reduce((expression, target, i) => {
      if (i === 0) return `${target[axis]}`
      const delta = target[axis] - follow.targets[i - 1][axis]
      if (delta === 0) return expression
      const progress = target.pan && smooth ? cubicEaseExpression(`(${t}-${target.at - target.pan})/${target.pan}`) : `gte(${t},${target.at})`
      return `${expression}+${delta}*${progress}`
    }, "")
    video.push(`scale=${Math.round(window.w * supersample)}:${Math.round(window.h * supersample)}:flags=lanczos`, "format=yuv444p",
      `zoompan=z='1+${follow.scale - 1}*${amount}':x='${zoomCropExpression("iw", `(${focus("x")})`)}':y='${zoomCropExpression("ih", `(${focus("y")})`)}':d=1:s=${window.w}x${window.h}:fps=${fps}`)
  } else if (zoom) {
    const t = `on*${1000 / fps}`
    const entry = zoom.lead ? cubicEaseExpression(`(${t}-${zoom.start - zoom.lead})/${zoom.lead}`) : "1"
    const exit = zoom.tail ? cubicEaseExpression(`(${zoom.end + zoom.tail}-${t})/${zoom.tail}`) : "1"
    const amount = smooth ? `(${entry}*${exit})` : "1"
    video.push(`scale=${Math.round(window.w * supersample)}:${Math.round(window.h * supersample)}:flags=lanczos`, "format=yuv444p",
      `zoompan=z='1+${zoom.scale - 1}*${amount}':x='${zoomCropExpression("iw", zoom.x)}':y='${zoomCropExpression("ih", zoom.y)}':d=1:s=${window.w}x${window.h}:fps=${fps}`)
  } else video.push(`scale=${window.w}:${window.h}:flags=lanczos`)
  video.push(`pad=${width}:${height}:${window.x}:${window.y}`, "setsar=1")
  // Inputs 1..n are the scene's chrome plates in order; each covers its frames up to the next one's first.
  const graph = [`[0:v]${video.join(",")}[chrome0]`]
  for (const [i, { frame }] of scene.chrome.entries()) {
    const next = scene.chrome[i + 1]?.frame
    const enable = scene.chrome.length === 1 ? "" : `:enable='between(n,${frame},${next === undefined ? frames - 1 : next - 1})'`
    const last = i === scene.chrome.length - 1
    graph.push(`[chrome${i}][${i + 1}:v]overlay=format=yuv444${enable}${last ? (caption ? "[framed]" : ",format=yuv420p[v]") : `[chrome${i + 1}]`}`)
  }
  if (caption) {
    const ramp = Math.min(Math.floor((frames - 1) / 2), Math.round(fps * 0.23))
    const animate = smooth && ramp > 0
    const phase = cubicEaseExpression(`min(n,${frames}-n)/${Math.max(1, ramp)}`)
    const shift = animate ? `+${Math.round(Math.min(width, height) * 0.035)}*(1-${phase})` : ""
    graph.push(`[${scene.chrome.length + 1}:v]format=rgba${animate ? `,fade=in:s=0:n=${ramp}:alpha=1,fade=out:s=${frames - 1 - ramp}:n=${ramp}:alpha=1` : ""}[ink]`,
      `[framed][ink]overlay=x='(W-w)/2':y='${captionY(plan)}${shift}':format=yuv444,format=yuv420p[v]`)
  }
  return graph.join(";")
}

/**
 * Where a caption plate sits: just under the framed page when the canvas has room for it there (portrait
 * and square letterboxing), so it reads as part of the shot; otherwise over the bottom of the page.
 */
export function captionY(plan: ComposePlan): string {
  const gap = Math.round(Math.min(plan.width, plan.height) * 0.04)
  const below = plan.window.y + plan.window.h + gap
  return `if(gte(H-${Math.round(plan.height * 0.04)}-h,${below}),${below},H-h-H*0.07)`
}

export function cardFilter(plan: ComposePlan): string {
  const rise = Math.round(Math.min(plan.width, plan.height) * 0.045)
  return `[0:v]format=yuv444p[bg];[1:v]format=rgba,fade=in:d=0.45:alpha=1[ink];[bg][ink]overlay=y='${rise}*(1-${cubicEaseExpression("t/0.45")})':format=yuv444,format=yuv420p[v]`
}

export function joinFilter(plan: ComposePlan): string {
  const clips = [...(plan.introFrames ? [{ frames: plan.introFrames, overlap: 0 }] : []), ...plan.scenes, ...(plan.outroFrames ? [{ frames: plan.outroFrames, overlap: 0 }] : [])]
  const filters = clips.map((_, i) => `[${i}:v]format=yuv444p,settb=1/${plan.fps},setpts=N[c${i}]`)
  let cursor = clips[0].frames
  let previous = "c0"
  for (const [i, clip] of clips.entries()) {
    if (i === 0) continue
    const inputs = `[${previous}][c${i}]`
    previous = `j${i}`
    const s = (frames: number) => seconds(frames * 1000 / plan.fps)
    filters.push(clip.overlap
      ? `${inputs}xfade=transition=fade:duration=${s(clip.overlap)}:offset=${s(cursor - clip.overlap)}[${previous}]`
      : `${inputs}concat=n=2:v=1:a=0,settb=1/${plan.fps},setpts=N[${previous}]`)
    cursor += clip.frames - clip.overlap
  }
  filters.push(`[${previous}]format=yuv420p[v]`)
  return filters.join(";")
}
