// The closed choices a compose spec can make for its score, shared by validation and the synthesizer.
export const MUSIC_MOODS = ["upbeat", "calm", "cinematic"] as const
export const MUSIC_ENERGIES = ["calm", "build", "full"] as const
export const MUSIC_KEYS = ["C", "C#", "D", "Eb", "E", "F", "F#", "G", "Ab", "A", "Bb", "B"] as const
export type MusicMood = typeof MUSIC_MOODS[number]
export type MusicEnergy = typeof MUSIC_ENERGIES[number]

/** What each mood plays when the spec leaves it out. */
export const MUSIC_DEFAULTS: Record<MusicMood, { key: typeof MUSIC_KEYS[number]; mode: "major" | "minor"; tempo: number; progression: string[] }> = {
  upbeat: { key: "D", mode: "major", tempo: 104, progression: ["I", "V", "vi", "IV"] },
  calm: { key: "F", mode: "major", tempo: 84, progression: ["I", "vi", "IV", "V"] },
  cinematic: { key: "A", mode: "minor", tempo: 90, progression: ["i", "VI", "III", "VII"] },
}
