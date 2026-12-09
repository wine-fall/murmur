// Application wiring (spec 01 §3.1 + 03-02 §2.4): construct the components,
// run the startup checks, wire the seams, run the loop as a single foreground
// process, shut down cleanly. The engine is the sole audio authority — the
// interim subprocess player is gone.

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

import { AudioContext } from 'node-web-audio-api'

import { IdleSensor, osIdleProbe } from './director/activity.ts'
import {
  CachedBedSource,
  DEFAULT_MANIFEST,
  defaultBedCacheDir,
  initialBedPosition,
  pullBed,
  readBedPosition,
  writeBedPosition,
  ytdlpDownload,
} from './audio/bed.ts'
import { CodexBrain } from './brain/codex-brain.ts'
import { ClaudeBrain, formatUsage, StubBrain, type RadioBrain } from './brain/brain.ts'
import { LiveCadence, PacingCadence } from './director/cadence.ts'
import { Compactor } from './memory/compaction.ts'
import { packageVersion, type Config, ttsFromFile } from './config.ts'
import type { Brain, Catalogue, Harness, MemoryStore, VoiceProvider } from './contracts.ts'
import type { SourceLine } from './host/ipc.ts'
import {
  canOpenBrowser,
  copyToClipboard,
  createIssueWithGh,
  ghReady,
  runGh,
  spawnClipboard,
} from './support/deliver.ts'
import { Director, openInBrowser, openInChrome, type DirectorDeps, type MusicWiring, type PacingWiring } from './director/director.ts'
import { dismissNotice, runNotices } from './support/notices.ts'
import { installLatest, isGlobalInstall, latestVersion, runUpdate } from './support/update.ts'
import { AudioEngine } from './audio/engine.ts'
import { ffmpegDecode, MIX_RATE, probeDurationS, probePlayableDurationS, probeStream } from './audio/ffmpeg.ts'
import { isFirstRun, runFirstRun, runProfileBootstrap } from './setup/first-run.ts'
import { prepareDevLog } from './support/dev-log.ts'
import { CliHost, type Host } from './host/host.ts'
import { HostedVoice } from './voice/hosted-voice.ts'
import { IpcHost, spawnTuiClient } from './host/ipc-host.ts'
import { InProcessMemoryStore, PersistentMemoryStore } from './memory/memory.ts'
import { commandShimPath, sentinelRoot } from './paths.ts'
import { personaFingerprint, signOff, StockLines, stockDir, type StockFingerprint } from './support/stock.ts'
import { stockLinesTask } from './brain/talk-tools.ts'
import { ChannelPool, channelUploads } from './music/channels.ts'
import { readMusicNotes, seedMusicPolicy } from './music/music-policy.ts'
import { RealWorldTopics, RWT_AVOID_DEPTH, RwtPool } from './brain/rwt.ts'
import { ProgramDesk } from './programs/desk.ts'
import { ProgramFile } from './programs/schedule.ts'
import { MusicProgrammer } from './music/music-programmer.ts'
import { startReport, type ReportDeps, type ReportSession } from './support/report.ts'
import { SteerResponder } from './brain/steer-responder.ts'
import { YtDlpMusicProvider, ytdlpRunner, youtubeMix, type YtDlpRunner } from './music/music.ts'
import { SourceAuthWatch } from './music/sources/auth.ts'
import { DailyLane } from './music/daily.ts'
import { Familiar, HOT_SONGS } from './music/familiar.ts'
import { NEIGHBOUR_ITEMS, NeighbourPool } from './music/neighbours.ts'
import { anonymousNetease, buildSource, CookieJars, cookieLeaser, dailyFeeds, defaultMounts, neteaseSearch, qqmusicSearch, type SourceBuildDeps } from './music/sources/build.ts'
import { runSources } from './music/sources/flow.ts'
import { TasteRefresher } from './music/sources/refresh.ts'
import { SourcesStore } from './music/sources/store.ts'
import { BilibiliWeb } from './music/sources/wbi.ts'
import { SOURCE_NAMES, TasteReader } from './music/sources/taste.ts'
import { detectLanguage } from './locale.ts'
import { loadPersona, personaLanguage, personaLine } from './brain/persona.ts'
import { withLanguage } from './prompts/persona.ts'
import { lineReader, quitLatch, runSetup, setupComplete, type SetupTargets } from './setup/guide.ts'
import { buildFindMusicInstruction } from './prompts/music.ts'
import { aboutSection } from './prompts/talk.ts'
import { LedgerScheduler } from './director/scheduler.ts'
import { readSettingsFile, SETTINGS_FILE, SettingsStore } from './host/settings.ts'
import {
  armSentinel,
  collectCrashed,
  crashDescription,
  offerCrashReport,
  readCrashWindow,
  uncleanExitNotice,
} from './support/sentinel.ts'
import { commandPin, preflightBun, preflightFfmpeg, preflightYtdlp } from './setup/startup.ts'
import { VizFeed } from './audio/viz.ts'
import { readVoiceConfig, type VoiceConfig, VOICE_CONFIG_FILE } from './voice/voice-config.ts'
import { StubVoice } from './voice/voice.ts'

// The memory store for a run (spec 05 §3.7): a real provider run persists to
// memoryDir; a stub run stays in-process so canned chatter never touches the
// real memory dir (stub isolation).
export function buildMemory(config: Config, log: (message: string) => void = () => {}): MemoryStore {
  if (config.brain !== 'stub') return new PersistentMemoryStore({ dir: config.memoryDir, log })
  return new InProcessMemoryStore()
}

// Off-the-loop profile compaction (spec 05 §3.6), only when persisting: a
// dedicated cheap-tier brain folds history into profile.md. The catch-up fold
// launches here, at boot — before the audio graph and the voice come up — so
// its model call overlaps the boot instead of the first segment, and a profile
// it lands is read by the first pack that is built after it (the profile is
// read at fetch time). It never blocks: the fold is unawaited.
// The real brain, on the one model (DESIGN §7 row 3), with every call's
// usage mirrored into the dev log by category (DESIGN §7 row 3).
function onlineBrain(config: Config, host: Pick<Host, 'debug'>): RadioBrain {
  const Provider = config.brain === 'codex' ? CodexBrain : ClaudeBrain
  return new Provider(config.model, (record) => host.debug?.(formatUsage(record)))
}

export function buildCompactor(
  memory: MemoryStore,
  brain: Pick<Brain, 'compactProfile'>,
  log: (message: string) => void = () => {},
): Compactor | undefined {
  if (!(memory instanceof PersistentMemoryStore)) return undefined
  const compactor = new Compactor(memory, brain, log)
  if (compactor.catchUp()) log('memory: folding what the last session left owed')
  return compactor
}

// Where the persona lives for this run (spec 05 §3.2): homed in the memory dir
// on a persistent run, the bundled seed directly on a stub run (no memory-dir
// writes). Pure — what actually LANDS at that home is the first-run flow's call
// (spec 06 §2.1: the onboarding seed, or the bundled seed when it is declined),
// and after that murmur never writes the file again.
export function resolvePersonaPath(config: Config, persistent: boolean): string {
  return persistent ? join(config.memoryDir, 'persona.md') : config.personaPath
}

// The front-end seam (spec 10 §2.1): the core never constructs a concrete host.
// `close` tears down whatever the choice brought with it — nothing at all for
// the plain host, the socket and the client process for the TUI.
export type HostBundle = { host: Host; close: () => Promise<void> }

// A packaged install (`npm i -g murmur-radio`) ships tui/ sources with no
// node_modules — and the global node_modules ancestor disables bun's
// auto-install, so the client would die resolving @opentui. Fill the gap once,
// here, right before the first TUI launch; a dev checkout (`make dev` ran
// `bun install`) is a no-op. A failure (offline, read-only global dir) reports
// false so buildHost can fall back to plain — and clears whatever the aborted
// install half-wrote, so the next boot retries instead of trusting the stub.
export function ensureTuiDeps(bunCmd: string, tuiDir: string): boolean {
  if (existsSync(join(tuiDir, 'node_modules'))) return true
  const run = spawnSync(bunCmd, ['install', '--silent'], { cwd: tuiDir, stdio: 'ignore' })
  if (run.status === 0) return true
  rmSync(join(tuiDir, 'node_modules'), { recursive: true, force: true })
  return false
}

// The dev log's one assembly point: config decided the path (src/support/dev-log.ts),
// here the directory is made and the aged-out days swept, and a host is only
// ever handed the path. Idempotent, so every entry point can open it.
function openDevLog(config: Config): string {
  prepareDevLog(config.devLog)
  return config.devLog
}

export async function buildHost(config: Config): Promise<HostBundle> {
  const plain = (): HostBundle => ({
    host: new CliHost(process.stdin, { devLog: openDevLog(config) }),
    close: () => Promise.resolve(),
  })
  if (config.frontEnd === 'plain') return plain()

  // Bun absent = the TUI is not offered at all (spec 10 §5.10): a half-started
  // front-end is worse than the plain one, and the radio still has to run. ONE
  // notice, not a wall of shell instructions — the setup conversation that
  // follows is where bun actually gets installed (spec 03-03 §7.1).
  const bun = await preflightBun(config.bunCmd)
  if (!bun.ok) {
    const bundle = plain()
    bundle.host.info('the terminal interface needs bun; using the plain one for now.')
    return bundle
  }

  if (!ensureTuiDeps(config.bunCmd, config.tuiDir)) {
    const bundle = plain()
    bundle.host.info('could not fetch the terminal interface packages; using the plain one for now.')
    return bundle
  }

  const host = new IpcHost({
    socketPath: config.tuiSocket,
    identity: { brain: config.brain, voice: config.voice },
    devLog: openDevLog(config),
  })
  await host.listen()
  const client = spawnTuiClient({
    bunCmd: config.bunCmd,
    entry: join(config.tuiDir, 'src', 'main.tsx'),
    socketPath: config.tuiSocket,
    onGone: (reason) => host.frontEndGone(reason),
  })
  return {
    host,
    close: async () => {
      await host.close()
      // The client exits on `bye`; this is the backstop against an orphan.
      client.kill()
    },
  }
}

// The visualizer feed (spec 10 §3.6): frames flow only while a front-end is
// attached AND subscribed, and the analyser tap is opened by that first
// subscription rather than here — a plain or unwatched run pays nothing
// (§5.5/§5.9). A vanished front-end unsubscribes itself (src/host/ipc-host.ts).
function attachVizFeed(host: IpcHost, engine: AudioEngine): VizFeed {
  const feed = new VizFeed({ tap: () => engine.spectrum(), send: (bins) => host.sendViz(bins) })
  host.setVizSubscriber((on, fps) => feed.set(on, fps))
  return feed
}

export function buildVoice(config: Config, notify: (message: string) => void = () => {}): VoiceProvider {
  switch (config.voice) {
    case 'stub':
      return new StubVoice()
    case 'hosted':
      // An unconfigured endpoint degrades the session, it does not end it
      // (spec 03-03 §7.1 point 4): the lines still land through the Host, the
      // voice is simply silent, and the setup conversation is what fixes it.
      if (config.ttsUrl === '') {
        notify('no voice endpoint yet — you will see the lines instead of hearing them.')
        return new StubVoice()
      }
      return new HostedVoice({
        baseUrl: config.ttsUrl,
        sentencePadS: config.ttsSentencePadS,
        ...(config.ttsReferenceId !== '' && { referenceId: config.ttsReferenceId }),
        ...(config.ttsApiKey !== '' && { apiKey: config.ttsApiKey }),
        ...(config.ttsModel !== '' && { model: config.ttsModel }),
        ...(config.ttsSeed !== undefined && { seed: config.ttsSeed }),
        ...(config.ttsSpeed !== undefined && { speed: config.ttsSpeed }),
      })
  }
}

// The one run-wide settings authority (spec 12 §2.4): seeded from the merged
// config so flags and env are respected at boot, persisting around whatever
// keys the user's own file already holds.
export function buildSettingsStore(
  resolved: Config,
  log: (message: string) => void = () => {},
): SettingsStore {
  const path = join(resolved.home, SETTINGS_FILE)
  const stored = readSettingsFile(path, log)
  return new SettingsStore({
    path,
    initial: {
      // `language` is the one knob with no flag or env surface (spec 12 §3.9),
      // so the FILE is its only source — Config cannot carry it, and seeding it
      // from `touched` alone would leave the override dead after a restart.
      ...(stored.language !== undefined && { language: stored.language }),
      anchorsEnabled: resolved.anchorsEnabled,
      musicEnabled: resolved.musicEnabled,
      cadenceMode: resolved.cadenceMode,
      musicEveryN: resolved.musicEveryN,
      gapSeconds: resolved.gapSeconds,
      recentWindow: resolved.recentWindow,
      muted: resolved.muted,
      tuiPet: resolved.tuiPet,
      rwtEnabled: resolved.rwtEnabled,
      playOrder: resolved.playOrder,
      aiShare: resolved.aiShare,
    },
    touched: stored,
    log,
  })
}

// Whether the music pipeline is constructed (spec 12 §3.2): whenever its
// dependencies exist, so the live toggle has something to enable. Boot-enabled
// music trusts the preflight (broken binaries = no pipeline, and the pane greys
// the toggle); boot-disabled music was never probed — the probe is a network
// search --no-music deliberately skips — so it builds optimistically and a
// later toggle-on degrades honestly at use.
export function musicWiringWanted(config: Config, hasBrain: boolean, setupMusicOk: boolean): boolean {
  return hasBrain && (config.musicEnabled ? setupMusicOk : true)
}

// The listener's taste (spec 14): the store behind sources.json, the digest
// reader, the auth watch, the refresher, and the adapter wiring — one object
// the music pipeline, the Director and the /sources conversation share.
// Built for a real provider run only: a stub run never reads sources.json
// (spec 14 §3.2, the isolation rule of spec 05 §3.7).
export type TasteWiring = {
  store: SourcesStore
  reader: TasteReader
  watch: SourceAuthWatch
  refresher: TasteRefresher
  build: SourceBuildDeps
  // The catalogues search_music may name beyond youtube: the mounted cookie
  // sources that can also play (spec 14 §2.4), read live.
  catalogues: () => Catalogue[]
  // The read-only lines the settings pane shows (spec 14 §3.1).
  lines: () => SourceLine[]
  // Exactly the object the Director takes. Built here rather than spelled
  // out at the call site: assembled there, `digest` was written without its
  // moment parameter and silently dropped it, so every pick got the static
  // render and the whole of §2.12 was dead in the real app while its tests
  // were green (codex review).
  forDirector: DirectorTaste
}

type DirectorTaste = NonNullable<DirectorDeps['taste']>

export function buildTaste(config: Config, host: Host, ytdlp: YtDlpRunner = ytdlpRunner(config.ytdlpCmd)): TasteWiring | undefined {
  if (config.brain === 'stub') return undefined
  const store = new SourcesStore({ path: config.sourcesPath, tasteDir: config.tasteDir, log: (m) => host.info(m) })
  const reader = new TasteReader({
    dir: config.tasteDir,
    mounted: () => store.mounted(),
    ...(host.debug !== undefined && { log: host.debug.bind(host) }),
  })
  const watch = new SourceAuthWatch({ store, host })
  const build: SourceBuildDeps = { ytdlp, jars: new CookieJars(ytdlp), store, openUrl: openInBrowser }
  const refresher = new TasteRefresher({ store, source: (id) => buildSource(id, store.read()[id]!, build), watch, host })
  return {
    store,
    reader,
    watch,
    refresher,
    build,
    forDirector: {
      digest: (moment) => reader.digest(moment),
      mounted: () => store.mounted(),
      maybeRefresh: () => void refresher.maybeRefresh(),
    },
    catalogues: () =>
      store.mounted().filter((id): id is 'bilibili' | 'netease' | 'qqmusic' => id === 'bilibili' || id === 'netease' || id === 'qqmusic'),
    lines: () => {
      const file = store.read()
      return store.mounted().map((id) => {
        const entry = file[id]!
        return { id, name: SOURCE_NAMES[id], status: entry.status, ...(entry.lastRefresh !== undefined && { refreshed: entry.lastRefresh }) }
      })
    },
  }
}

// Music wiring (find+pull -> cadence -> engine), or undefined when the session
// can never play music: a failed preflight or the stub brain (the harness
// behind the pick task is the real SDK). The cadence reads the live settings,
// so the pane's mix gear lands at the next boundary.
function buildMusic(
  config: Config,
  settings: SettingsStore,
  harness: Harness,
  engine: AudioEngine,
  host: Host,
  taste: TasteWiring | undefined,
): MusicWiring {
  // The anonymous NetEase reads (spec 14 3.10): the mood pool, a song's
  // neighbours and an artist's own ranking, none of which needs an account.
  const anonymous = anonymousNetease()
  // The neighbours of the song on air: filled from submit_pick while that
  // song plays, read from cache at the pick after it.
  const neighbours = new NeighbourPool({
    similar: (songId) => anonymous.similarSongs(songId, NEIGHBOUR_ITEMS),
    mix: youtubeMix(ytdlpRunner(config.ytdlpCmd)),
    ...(host.debug !== undefined && { log: host.debug.bind(host) }),
  })
  const familiar = new Familiar({
    rows: () => taste?.reader.rows() ?? [],
    hotSongs: (artist) => anonymous.artistHotSongs(artist, HOT_SONGS),
    ...(host.debug !== undefined && { log: host.debug.bind(host) }),
  })
  // With taste wired the provider leases the mounted host's jar per call
  // (spec 14 §2.5) and can search NetEase; without it, it is exactly the
  // cookie-less provider it always was.
  // Bilibili's own web API, anonymous (spec 14 §2.4/§2.5): the search page and
  // the play url the provider tries before yt-dlp, and the space listing the
  // curated channels read. One instance, so one handshake serves all three.
  const bilibili = new BilibiliWeb()
  const provider = new YtDlpMusicProvider({
    binary: config.ytdlpCmd,
    bilibili,
    neighbours: { search: (query, limit) => neighbours.search(query, limit) },
    // The mood pool reads anonymously (spec 14 3.10), so it is wired for a
    // listener who has mounted nothing.
    playlists: { search: (query, limit) => anonymous.playlistPool(query, limit) },
    ...(taste !== undefined && { cookies: cookieLeaser(taste.build), netease: neteaseSearch(taste.build), qqmusic: qqmusicSearch(taste.build) }),
  })
  // The listener's notes file, seeded once so it is discoverable and read
  // fresh per pick so an edit lands on the next song (spec 03-01 §2.3).
  if (seedMusicPolicy(config.musicPolicyPath)) host.debug?.(`music.policy seeded ${config.musicPolicyPath}`)
  // The curated channels and tags (spec 14 §2.9): an extra place to LOOK for a
  // song, never taste. The list refreshes from GitHub and the pool of recent
  // uploads from the channels and tags themselves, both off the live loop and
  // both cached.
  const ytdlp = ytdlpRunner(config.ytdlpCmd)
  const channelPool = new ChannelPool({
    uploads: channelUploads({ run: ytdlp, space: bilibili }),
    ...(host.debug !== undefined && { debug: host.debug.bind(host) }),
  })
  const source = new MusicProgrammer({
    brain: harness,
    provider,
    model: config.model,
    probe: (s, headers, startS) => probeStream(s, config.ffmpegCmd, undefined, headers, startS),
    // The taste paragraph rides the instruction only while a digest exists.
    instruction: () =>
      buildFindMusicInstruction(readMusicNotes(config.musicPolicyPath), {
        taste: taste !== undefined && taste.reader.digest() !== '',
        channels: channelPool.count() > 0,
      }),
    // The discovery wiring (spec 14 3.10): the neighbour pool this pick
    // fills for the next one, and what the listener already knows of a
    // candidate. The ranking behind the label is anonymous, so the judge is
    // wired whether or not an account is mounted; with none, its rows are
    // empty and only murmur's own airs and the ranking can make a song
    // familiar.
    discovery: {
      prime: (ref: string) => void neighbours.prime(ref),
      label: (title: string, artist: string, played: readonly string[]) => familiar.label(title, artist, played),
    },
    channels: {
      count: () => channelPool.count(),
      search: (query, limit) => channelPool.search(query, limit),
      isTagRow: (ref) => channelPool.isTagRow(ref),
      maybeRefresh: () => channelPool.maybeRefresh(),
    },
    ...(taste !== undefined && {
      taste: {
        catalogues: taste.catalogues,
        onAuthFailure: (err) => taste.watch.note(err),
        probeDurationS: (s, headers, startS) => probePlayableDurationS(s, config.ffmpegCmd, undefined, headers, startS),
        // Where a found song plays from (spec 14 §2.13). Read per submit, so
        // the /sources card lands on the next pick without a restart.
        playOrder: () => settings.current().playOrder,
      },
    }),
    // Discovery stage timings land in the dev log (issue #76).
    ...(host.debug !== undefined && { debug: host.debug.bind(host) }),
  })
  const configured = new LiveCadence({
    settings: () => settings.current(),
    brain: harness,
    model: config.model,
  })
  // Gating composes with the chosen cadence rather than replacing it (spec 07
  // §2.5): an empty room gets music/bed, everything else is the user's policy.
  const cadence = config.gatingEnabled ? new PacingCadence(configured) : configured
  // The daily lane (spec 14 3.10): read over the accounts that are mounted,
  // so a session with none has no lane rather than an empty one.
  const daily =
    taste === undefined
      ? undefined
      : new DailyLane({
          feeds: () => dailyFeeds(taste.build),
          ...(host.debug !== undefined && { log: host.debug.bind(host) }),
        })
  return {
    source,
    cadence,
    engine,
    aiRows: () => channelPool.aiRows(),
    ...(daily !== undefined && { daily: { maybeRefresh: () => void daily.maybeRefresh(), block: () => daily.block() } }) }
}

// The language the gists are written in (spec 13 §3.5), read where the host
// reads its own: the listener's override, else what the persona says it
// speaks, else the persona's own prose held up as the example — a generated
// persona is written in the listener's language and never names it (spec 06
// §2.2), and the machine locale is not a record of anything.
const PERSONA_SAMPLE_CHARS = 120

export function rwtLanguage(override: string | undefined, persona: string): string {
  const named = override ?? personaLanguage(persona)
  if (named !== undefined) return named
  const prose = persona
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line !== '' && !line.startsWith('#'))
  return `the language this is written in: "${(prose ?? persona).slice(0, PERSONA_SAMPLE_CHARS)}"`
}

// Real-world topics (spec 13): the pool under cache/, the fetch on the one
// model, the items read by the programs that plan with them (spec 15 §2.1).
// `language` and the profile's About
// section are read at fetch time, so an override or a compaction lands on
// the next refresh; region is the system timezone, in the prompt only, never
// stored.
export function buildRwt(
  config: Config,
  brain: Pick<Brain, 'fetchTopics'>,
  language: () => string,
  host: Host,
  memory: Pick<MemoryStore, 'profile' | 'recentRwt'>,
): RealWorldTopics {
  return new RealWorldTopics({
    pool: new RwtPool({
      path: config.rwtPoolPath,
      ttlHours: config.rwtTtlHours,
      staleHours: config.rwtStaleHours,
      ...(host.debug !== undefined && { log: host.debug.bind(host) }),
    }),
    brain,
    request: () => ({
      language: language(),
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      // en-CA is the one locale whose short date is ISO YYYY-MM-DD, local.
      today: new Date().toLocaleDateString('en-CA'),
      follows: aboutSection(memory.profile()),
    }),
    covered: () => memory.recentRwt(RWT_AVOID_DEPTH),
    ...(host.debug !== undefined && { log: host.debug.bind(host) }),
  })
}

// Presence wiring (spec 07). The sensor is what puts the activity cue in the
// pack and stretches the away gap, so it rides along whenever EITHER feature
// is on — but with both off, the block is dropped entirely and the Director is
// exactly its pre-spec-07 self (§5.15: not merely no anchors, but unchanged
// prompts and unchanged timing).
export function buildPacing(config: Config, memory: MemoryStore): PacingWiring | undefined {
  if (!config.anchorsEnabled && !config.gatingEnabled) return undefined
  const probe = osIdleProbe()
  return {
    sensor: new IdleSensor({ ...(probe !== undefined && { probe }) }),
    // Always constructed (spec 12 §3.2): the Director's fire site consults the
    // live anchorsEnabled, so the pane's toggle works without a restart. The
    // both-flags-off boot above stays the pre-spec-07 escape hatch — a state
    // the pane itself cannot reach (gating is not a pane knob).
    scheduler: new LedgerScheduler(memory),
    gating: config.gatingEnabled,
  }
}

// The explicit re-entry for a listener who declined the bootstrap on their
// first run (spec 06 §3.4): `murmur --bootstrap-profile` runs the same one-shot
// task standalone, no broadcast. Returns whether a profile was written.
export async function runBootstrapProfileCli(config: Config): Promise<boolean> {
  const host = new CliHost(process.stdin, { devLog: openDevLog(config) })
  if (config.brain === 'stub') {
    host.info('the profile bootstrap needs the real brain: run again without --brain stub.')
    return false
  }
  host.info('reading your Claude Code history to build a first listener profile...')
  const memory = new PersistentMemoryStore({ dir: config.memoryDir, log: (m) => host.info(m) })
  const ok = await runProfileBootstrap({
    harness: onlineBrain(config, host),
    memory,
    host,
    model: config.model,
  })
  if (!ok) host.info('nothing was written (see the dev log for why).')
  return ok
}

// What the setup conversation is allowed to look at and repair this run
// (spec 03-03 §7.1). The voice readers are thunks: the guide may write
// voice.json mid-conversation, and the recheck has to read the world again.
// How this process was started: the node, and the script it ran (through the
// bin symlink to dist/main.js on an installed run). The command pin reads it.
export type Launch = { readonly node: string; readonly script: string | undefined }
const THIS_LAUNCH: Launch = { node: process.execPath, script: process.argv[1] }

export function setupTargets(
  config: Config,
  over: Partial<SetupTargets> = {},
  launch: Launch = THIS_LAUNCH,
): SetupTargets {
  const saved = (): VoiceConfig | null => readVoiceConfig(join(config.home, VOICE_CONFIG_FILE))
  const pin =
    launch.script !== undefined && existsSync(launch.script)
      ? commandPin(launch.node, realpathSync(launch.script))
      : null
  const shim = commandShimPath()
  return {
    brain: config.brain,
    model: config.model,
    ytdlp: config.ytdlpCmd,
    ffmpeg: config.ffmpegCmd,
    bunCmd: config.bunCmd,
    home: config.home,
    wantsMusic: config.musicEnabled,
    wantsBun: config.frontEnd === 'tui',
    // Always considered, never read off the voice knob: with no endpoint the
    // knob says 'stub', the stub engine works, no probe fails — and a new
    // listener would never be told at boot that the radio has no real voice
    // (issue #93). A configured endpoint or a recorded decline is what removes
    // it from the offer; it is an offer item, never a blocker.
    wantsVoice: true,
    ...(pin !== null && {
      pin: {
        ...pin,
        shim,
        onPath: () => (process.env.PATH ?? '').split(':').includes(dirname(shim)),
      },
    }),
    // Env/flags keep precedence over the file, exactly as parseCli layered it.
    voiceUrl: () => config.ttsUrl || (saved()?.ttsUrl ?? ''),
    // The file as written, for the run to wire itself from: a hosted endpoint
    // is a key and a model header too, not a URL alone (issue #96).
    voiceConfig: saved,
    // The endpoint the run is actually SPEAKING through — the same layering
    // parseCli did (voice.json < env < flags), collapsed back into one config.
    // A tool that uploads to the endpoint has to reach this one, not the file:
    // a .env-configured listener has no voice.json at all.
    effectiveVoice: (): VoiceConfig | null => {
      const file = saved()
      // The merged boot config cannot answer this: it was layered once, so a
      // voice.json the conversation rewrites mid-session stays shadowed by what
      // the run started with — and a second /setup would read the old pace and
      // the old voice. The file is re-read and laid under exactly what env and
      // flags stated for THIS run, which is voiceAfterSetup's rule and what the
      // run itself re-resolves to.
      const stated = config.ttsOverrides
      const ttsUrl = (stated.ttsUrl ?? file?.ttsUrl ?? '').trim()
      if (ttsUrl === '') return null
      // A saved key is bound to the saved endpoint (spec 03-03 §7.2): pointing
      // the run elsewhere leaves the credential behind rather than handing it
      // to another host.
      const fileKey = file !== null && file.ttsUrl.trim() === ttsUrl ? file.apiKey : undefined
      const apiKey = stated.ttsApiKey ?? fileKey
      const model = stated.ttsModel ?? file?.model
      const referenceId = stated.ttsReferenceId ?? file?.referenceId
      const seed = stated.ttsSeed ?? file?.seed
      const speed = stated.ttsSpeed ?? file?.speed
      return {
        ttsUrl,
        ...(model !== undefined && model !== '' && { model }),
        ...(referenceId !== undefined && referenceId !== '' && { referenceId }),
        ...(apiKey !== undefined && apiKey !== '' && { apiKey }),
        ...(seed !== undefined && { seed }),
        ...(speed !== undefined && { speed }),
      }
    },
    ...over,
  }
}

// The voice a run speaks with once the setup conversation has had its turn.
// An endpoint that appeared DURING this boot is one the listener just set up
// through the guide (spec 03-03 §7.2), so it is heard now rather than next
// time — that is what makes §7.3 criterion 5's "audible line" true.
//
// Two things it must never do: override a voice the listener ASKED for (an
// explicit `--voice stub` is a request for silence this run, and the endpoint
// is still saved for the next one), or touch a run that already had an
// endpoint. The result is the single source for both what plays and what the
// banner reports.
// A hosted endpoint is the whole config, not the URL: fish.audio needs the key
// and the `model` header on every call (issue #96), so the knobs travel
// together or the freshly configured voice cannot speak.
export function voiceAfterSetup(config: Config, saved: VoiceConfig | null): Config {
  if (saved === null) return config
  // The layering boot used, re-run over the rewritten file: every knob the
  // file states follows the file, and only what env or a flag stated for THIS
  // run stands over it (voice.json < env < flags, per knob). Filling only the
  // knobs the run had empty looked the same on a first setup, but a run that
  // BOOTED from voice.json already held the file's old id, so a conversation
  // that pinned a new voice or pace changed nothing this run could hear.
  const stated = config.ttsOverrides
  const endpoint = stated.ttsUrl ?? saved.ttsUrl.trim()
  // Spelled out per knob: zod types a partial's members `T | undefined`, and
  // a bare spread would widen Config's strings.
  const next: Config = {
    ...config,
    ...ttsFromFile(saved, endpoint),
    ...(stated.ttsUrl !== undefined && { ttsUrl: stated.ttsUrl }),
    ...(stated.ttsModel !== undefined && { ttsModel: stated.ttsModel }),
    ...(stated.ttsReferenceId !== undefined && { ttsReferenceId: stated.ttsReferenceId }),
    ...(stated.ttsApiKey !== undefined && { ttsApiKey: stated.ttsApiKey }),
    ...(stated.ttsSeed !== undefined && { ttsSeed: stated.ttsSeed }),
    ...(stated.ttsSpeed !== undefined && { ttsSpeed: stated.ttsSpeed }),
  }
  // WHICH provider speaks is a preference, so only a stub nobody asked for is
  // promoted — `--voice hosted` still gets the new endpoint, `--voice stub`
  // still gets silence.
  return config.voiceExplicit ? next : { ...next, voice: 'hosted' }
}

// Whether the /setup recall's outcome needs a live provider swap (spec 10
// §3.4): exactly the knobs buildVoice reads.
export function voiceChanged(a: Config, b: Config): boolean {
  return (
    a.voice !== b.voice ||
    a.ttsUrl !== b.ttsUrl ||
    a.ttsApiKey !== b.ttsApiKey ||
    a.ttsReferenceId !== b.ttsReferenceId ||
    a.ttsModel !== b.ttsModel ||
    a.ttsSeed !== b.ttsSeed ||
    a.ttsSpeed !== b.ttsSpeed
  )
}

// `--setup-music` covers the music binaries and nothing else — the command pin
// included (spec 03-03 §7.5), however this run was launched.
export function musicSetupTargets(config: Config, launch: Launch = THIS_LAUNCH): SetupTargets {
  const { pin: _pin, ...music } = setupTargets(
    config,
    { wantsMusic: true, wantsBun: false, wantsVoice: false },
    launch,
  )
  return music
}

// The explicit setup entries (spec 03-03 §7.1): `murmur --setup` walks the whole
// onboarding surface and `murmur --setup-music` just the music binaries — each a
// separate serial conversation, never woven into a first run. No broadcast.
export async function runSetupCli(config: Config, { musicOnly = false } = {}): Promise<boolean> {
  const host = new CliHost(process.stdin, { devLog: openDevLog(config) })
  if (config.brain === 'stub') {
    host.info('the setup guide needs the real brain: run again without --brain stub.')
    return false
  }
  const targets = musicOnly ? musicSetupTargets(config) : setupTargets(config)
  // The explicit entries run the same conversation, so they get the same
  // civilized Ctrl-C: fire the latch, let the reads decline through.
  const quit = quitLatch()
  const offSigint = escalatingSigint(host, () => quit.fire())
  let outcome
  try {
    outcome = await runSetup({
      host,
      guide: onlineBrain(config, host),
      targets,
      explicit: true,
      quit,
      settings: buildSettingsStore(config, (m) => host.info(m)),
    })
  } finally {
    offSigint()
  }
  // Complete means every piece this entry actually covered, bun included: with
  // the TUI the default front-end, an unrepaired bun is a real gap, not a note.
  const ok = setupComplete(targets, outcome)
  host.info(ok ? 'setup is complete.' : 'some pieces are still not set up.')
  return ok
}

// The one two-press Ctrl-C escalation (spec 01 §3.6, extended to the Q&A
// flows): the first press announces and runs the phase's own quiesce action —
// fire the quit latch during onboarding, ask the Director to stop during the
// broadcast — and a second press forces exit. Returns the dispose that hands
// SIGINT to the next phase.
export function escalatingSigint(host: Host, onFirst: () => void, onForce: () => void = () => {}): () => void {
  let interrupted = false
  const handler = (): void => {
    if (interrupted) {
      // The forced exit is still the listener LEAVING, not a crash: whatever
      // the phase has to put down before the process dies goes here.
      onForce()
      process.exit(1)
    }
    interrupted = true
    host.info('stopping...')
    onFirst()
  }
  process.on('SIGINT', handler)
  return () => void process.off('SIGINT', handler)
}

// The persona as it sits on disk, for the stock fingerprint (spec 04 §3.6):
// the file's own bytes, so any edit to it retires the stock it produced. null =
// no persona to speak from, which is a run with no stock.
function readPersonaText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return null
  }
}

// Which voice a stock file was made in (spec 04 §3.6): the provider plus every
// knob that changes how the host SOUNDS. A run that does not match does not
// play what the old voice said.
function voiceIdentity(config: Config): string {
  return [config.voice, config.ttsUrl, config.ttsModel, config.ttsReferenceId, config.ttsSpeed].join('|')
}

export async function runApp(config: Config, maxSegments?: number): Promise<void> {
  // Read before anything of this run's own reaches the log: it is the upper
  // bound of a crashed run's log window below, and every line under it belongs
  // to the run that died, not to this one.
  const bootedAt = new Date()
  // The front-end is chosen (and, for the TUI, spawned) FIRST: everything the
  // startup checks and the first run ask has to reach whoever is watching.
  const { host, close: closeFrontEnd } = await buildHost(config)
  // The crash sentinel (spec 10 §3.2-C): only a real broadcast arms one — the
  // short-lived entry points below come and go too often to tell a crash from a
  // neighbour. Read BEFORE arming, so a reused pid cannot overwrite the record
  // its predecessor left behind.
  const sentinelDir = sentinelRoot(config.home)
  // Collected — and so cleared — here, before this run arms its own: whatever
  // happens next, a lost run is raised exactly once. The offer that follows it
  // waits until the report floor exists (below); a stub run has no brain to
  // write the description with and degrades to the notice alone, said now.
  const crashed = collectCrashed(sentinelDir)
  if (config.brain === 'stub') {
    const uncleanExit = uncleanExitNotice(crashed)
    if (uncleanExit !== null) host.info(uncleanExit)
  }
  const disarm = armSentinel(sentinelDir, config.logEvidence)
  // Disarming is deliberate, never a `finally`: a run that throws its way out
  // is exactly the crash the next boot has to notice, so only the paths that
  // END the broadcast on purpose put the sentinel down. It is idempotent, so
  // several of them may fire.
  // A real provider run persists memory + homes the persona in the memory dir;
  // a stub run stays fully in-process (spec 05 §3.2/§3.7).
  const persistent = config.brain !== 'stub'
  // The harnessed brain drives music discovery; the stub has no harness, so a
  // stub session is talk-only by construction.
  const online = config.brain !== 'stub' ? onlineBrain(config, host) : null
  const brain = online ?? new StubBrain()
  const memory = buildMemory(config, (m) => host.info(m))
  const compactor = buildCompactor(memory, brain, (m) => host.info(m))

  // The device decides the real rate (a 44.1 kHz headset ignores the request);
  // the decoder follows it, and the log names the clock the air runs on.
  const context = new AudioContext({ sampleRate: MIX_RATE, latencyHint: 'playback' })
  if (context.sampleRate !== MIX_RATE) host.info(`audio: output runs at ${context.sampleRate} Hz`)
  const engine = new AudioEngine({
    context,
    decode: (source, signal, startS, headers, lengthS) =>
      ffmpegDecode(source, {
        ffmpegCmd: config.ffmpegCmd,
        signal,
        rate: context.sampleRate,
        ...(startS !== undefined && { startS }),
        ...(headers !== undefined && { headers }),
        ...(lengthS !== undefined && { lengthS }),
      }),
    log: (m) => host.info(m),
  })

  // Only the front-end that can draw a spectrum gets one wired up at all.
  const viz = host instanceof IpcHost ? attachVizFeed(host, engine) : undefined

  // First run (spec 06 §2.1): before the banner and the first segment — the
  // radio must not talk over the questions. Total: it always returns a loadable
  // persona path, so the radio always boots.
  // The listener can leave DURING onboarding (spec 01 §3.6 extended): a typed
  // /quit — which is also what Ctrl-C in the TUI sends — fires this latch,
  // every pending Q&A read declines instantly, and the run shuts down instead
  // of going on the air.
  const quit = quitLatch()
  // The side channel: the host fires the latch when /quit ARRIVES, so a
  // listener stuck behind a long model call (no read open) still leaves.
  // A /quit typed during the farewell (spec 04 §3.6) cuts it, the way a second
  // Ctrl-C does; outside that stretch it is the latch alone, as before.
  let cutFarewell: () => void = () => {}
  host.onQuit?.(() => {
    quit.fire()
    cutFarewell()
  })
  // Armed from here until the Director's handler takes over, so a plain-mode
  // Ctrl-C anywhere in the pre-broadcast stretch (first-run, the setup
  // conversation, the bed pull) is a civilized exit, not a bare death.
  const offOnboardingSigint = escalatingSigint(host, () => quit.fire(), disarm)
  // The default output language, read once from the machine (spec 06 §3.2).
  // Nothing re-reads it: from here the persona names the language it speaks.
  const language = detectLanguage()
  // The live settings authority (spec 12 §2.4), seeded from the merged config:
  // everything below reads it instead of captured scalars. Built BEFORE the
  // first run and the setup conversation, which turns its language knob (§3.9); the voice knobs
  // that conversation can change are not settings, so nothing here waits on it.
  const settings = buildSettingsStore(config, (m) => host.info(m))
  // The listener's mute is the engine's master gain (spec 12 §3.4): applied
  // from the persisted state as soon as BOTH exist and on every change — the
  // program never notices, only the speakers do. Before anything can play,
  // stock opener included (spec 04 §3.6), so muted means muted from the first
  // sample rather than from the first thing that asks.
  if (settings.current().muted) engine.setMuted(true)
  settings.onChange((next) => engine.setMuted(next.muted))
  // The listener's taste (spec 14), on a real run only. Built BEFORE the first
  // run: its sources card (§3.9) runs the same /sources conversation the
  // Director later parks on, so the one closure serves both.
  const taste = buildTaste(config, host)
  const sourcesRecall =
    taste === undefined
      ? undefined
      : () =>
          runSources({
            host,
            store: taste.store,
            quit,
            refresher: taste.refresher,
            watch: taste.watch,
            mounts: defaultMounts(taste.build),
            build: (id, entry) => buildSource(id, entry, taste.build),
            forgetCookies: () => taste.build.jars.drop(),
            // Where a found song plays from (spec 14 §2.13): the card writes
            // through the same authority the pick reads at submit time.
            playOrder: {
              read: () => settings.current().playOrder,
              write: (order) => void settings.set({ playOrder: [...order] }),
            },
            openUrl: openInChrome,
          })
  let personaPath = resolvePersonaPath(config, persistent)
  if (memory instanceof PersistentMemoryStore && isFirstRun(config.memoryDir)) {
    personaPath = await runFirstRun({
      host,
      brain,
      memory,
      memoryDir: config.memoryDir,
      fallbackSeedPath: config.personaPath,
      model: config.model,
      language,
      quit,
      // No harness (a stub run) = slice B is never offered.
      ...(online !== null && { harness: online }),
      // No taste (a stub run) = the sources card is never shown.
      ...(sourcesRecall !== undefined && { sourcesRecall }),
    })
  }
  const persona = loadPersona(personaPath, language)

  // Conversational onboarding (spec 03-03 §7.1): AFTER the first run, and a
  // separate serial conversation from it. The deterministic probes name what is
  // missing and murmur offers — once per boot — to fix it by talking. A decline
  // is remembered on the tier-3 ledger so later boots stay quiet. The radio
  // launches either way; the gaps only decide how degraded it starts.
  // A configured endpoint the Director watched fail auth (issue #97): the
  // flag turns the endpoint back into a gap for the /setup recall's probes,
  // and a successful swap clears it.
  const voiceAuthDown = { current: false }
  const targets = setupTargets(config, { voiceFailing: () => voiceAuthDown.current })
  // The endpoint this run speaks through. Resolved here for the stock
  // fingerprint below and re-resolved after the conversation, so an endpoint
  // saved during it is heard THIS boot rather than the next one. `let`: the
  // /setup recall re-resolves the same way and swaps the live provider.
  let resolved = voiceAfterSetup(config, targets.voiceConfig())

  // Stock lines (spec 04 §3.6): the opener set and the farewell the radio kept
  // from an earlier sitting. Built here — persona, language and endpoint are
  // all settled — and read BEFORE the gear probes, the bed pull and the banner,
  // so the first beat is on the air while the rest of the boot runs behind it.
  // A stub run has no brain to generate with, which is what keeps STUB=1 silent.
  const stock =
    online === null
      ? undefined
      : new StockLines({
          dir: stockDir(),
          brain: { stockLines: (req) => online.runTask(stockLinesTask(req, config.model)) },
          // The delegate below, reached late: the refresh runs mid-session, so
          // it speaks through whatever provider is live by then.
          voice: { synthesize: (text) => voice.synthesize(text) },
          fingerprint: (): StockFingerprint | null => {
            // A run with no real voice has nothing to pre-render: generating
            // would spend a model call and a silent synthesis for audio nobody
            // can hear. Null here is the same silence as a missing file.
            if (resolved.voice === 'stub' || resolved.ttsUrl === '') return null
            const text = readPersonaText(personaPath)
            if (text === null) return null
            return {
              voice: voiceIdentity(resolved),
              language: settings.current().language ?? '',
              persona: personaFingerprint(text),
            }
          },
          // The persona under the LIVE language knob, exactly as the Director
          // renders it (spec 12 §3.9): the fingerprint records that language,
          // so the lines have to be written in it.
          context: () => ({
            persona: withLanguage(persona, settings.current().language),
            profile: memory.profile(),
          }),
          log: (m) => host.debug?.(m),
        })
  const opener = stock?.opener() ?? []
  const first = opener[0]
  // Unawaited: the whole point is that the rest of the boot runs underneath it.
  // The Director holds the promise so the next beat does not play OVER it — the
  // engine mixes the voice channel rather than queueing it.
  let bootPlaying = Promise.resolve()
  if (first !== undefined) {
    // Through the engine, never a raw player: the bed ducks under it like any
    // talk clip. Unawaited — the whole point is that the boot runs underneath.
    bootPlaying = engine.play(first.clip).catch(() => {})
    host.debug?.('stock.opener aired n=1')
  }

  let setupMusicOk = false
  if (online !== null && !quit.requested) {
    const outcome = await runSetup({
      host,
      guide: online,
      targets,
      quit,
      settings,
      ...(memory instanceof PersistentMemoryStore && { ledger: memory }),
    })
    setupMusicOk = outcome.musicOk
  }
  if (quit.requested) {
    offOnboardingSigint()
    disarm()
    host.info('stopped before the broadcast.')
    viz?.stop()
    await engine.aclose()
    await closeFrontEnd()
    return
  }
  // Re-resolved after the conversation, so an endpoint saved during it is heard
  // THIS boot rather than the next one — and so the banner reports the voice
  // that is actually playing, not the one the flags asked for.
  resolved = voiceAfterSetup(config, targets.voiceConfig())
  // The delegate is what everything holds; the provider behind it can be
  // swapped by the /setup recall without anyone noticing (spec 10 §3.4).
  let liveVoice = buildVoice(resolved, (m) => host.info(m))
  const voice: VoiceProvider = {
    start: () => liveVoice.start(),
    synthesize: (text) => liveVoice.synthesize(text),
    close: () => liveVoice.close(),
  }
  // The bed (spec 03-04): first-run pull at loading time, then local-only. Any
  // failure degrades to no bed; the radio still starts. Independent of the
  // music check — a warm cache needs no yt-dlp, so talk-only sessions keep it.
  const bedCacheDir = defaultBedCacheDir()
  if (config.bedEnabled && !quit.requested) {
    await pullBed({
      manifest: DEFAULT_MANIFEST,
      cacheDir: bedCacheDir,
      download: (ref, destBase) => ytdlpDownload(ref, destBase, config.ytdlpCmd),
      log: (m) => host.info(m),
      // A Ctrl-C during the pull stops it at the next ref boundary (the
      // in-flight download still runs out — ytdlpDownload has no abort seam).
      shouldStop: () => quit.requested,
    })
    const bed = new CachedBedSource(bedCacheDir)
    // Pick up where the last run left off (spec 03-04 resume); nothing saved
    // (or a stale/vanished position) starts a random track at a random
    // in-bounds offset, so no two fresh boots open on the same bars.
    await engine.startBed(
      bed,
      await initialBedPosition(bed.tracks(), readBedPosition(bedCacheDir), (t) => probeDurationS(t)),
    )
  }

  const music =
    musicWiringWanted(config, online !== null, setupMusicOk) && online !== null
      ? buildMusic(config, settings, online, engine, host, taste)
      : undefined
  const pacing = buildPacing(config, memory)
  // The agentic reply turn (spec 11): rides the same harness as the pick task,
  // on the main tier — the reply is the soul. A stub run has no harness, so the
  // Director keeps its tool-less respond path there by construction.
  const steer = online !== null ? new SteerResponder({ brain: online, model: config.model }) : undefined

  // The mid-broadcast /setup recall (spec 10 §3.4, closes issue #97's reopen
  // gap): the same conversation as boot, explicit like `make setup` (no
  // standing decline), with the outcome applied live where it can be — the
  // voice provider swaps behind the delegate; a music repair waits for the
  // wiring the next boot builds, and says so.
  let onSetupQuit: () => void = () => {}
  let onVoiceSwap: () => void = () => {}
  const setupRecall =
    online !== null
      ? async (): Promise<void> => {
          const outcome = await runSetup({ host, guide: online, targets, quit, explicit: true, settings })
          const next = voiceAfterSetup(config, targets.voiceConfig())
          if (voiceChanged(resolved, next)) {
            resolved = next
            const old = liveVoice
            liveVoice = buildVoice(resolved, (m) => host.info(m))
            await liveVoice.start()
            voiceAuthDown.current = false
            // The buffered look-ahead was synthesized by the old provider,
            // whose close removes its temp clips — drop it before closing.
            onVoiceSwap()
            // A grace before the close: the clip on air may still be
            // streaming from the old provider's directory.
            // ponytail: a timer, not a refcount — clips are seconds long and
            // the leak on early exit is one temp dir the OS reaps.
            setTimeout(() => void old.close().catch(() => {}), 60_000).unref()
            host.info('the voice change is live.', 'flow')
            if (host instanceof IpcHost) {
              host.refreshIdentity({ voice: resolved.voice })
              host.sendSettings()
            }
          } else if (voiceAuthDown.current && targets.wantsVoice && outcome.voiceOk) {
            // Repaired on disk but not in this process: the endpoint knobs
            // come from the environment, which outranks the saved file.
            host.info('the endpoint settings come from your environment — update .env and restart to apply the fix.')
          }
          if (targets.wantsMusic && outcome.musicOk && music === undefined) {
            host.info('music tools are ready — they wire up on the next boot.')
          }
          // A /quit typed INTO the setup conversation was consumed by its
          // reader; hand it to the Director so leaving still works.
          if (quit.requested) onSetupQuit()
        }
      : undefined

  // $EDITOR over the terminal the plain host is already sharing with the
  // listener: the radio keeps playing to it while they read.
  const spawnEditor = (path: string): Promise<void> =>
    new Promise<void>((resolve) => {
      const child = spawn(process.env.EDITOR ?? process.env.VISUAL ?? 'vi', [path], {
        stdio: 'inherit',
      })
      child.on('error', () => resolve())
      child.on('close', () => resolve())
    })

  // The report floor (spec 10 §3.2-C): a feedback command opens a short
  // conversation that leaves a draft on disk. Always wired — a stub run just
  // skips the question and renders the draft from the log alone.
  const reportDeps: ReportDeps = {
    host,
    home: resolved.home,
    logs: config.logEvidence,
    facts: {
      version: packageVersion(),
      platform: `${process.platform} ${process.arch}`,
      brain: { actual: config.brain, requested: config.brain },
      voice: { actual: resolved.voice, requested: config.voice },
      frontEnd: { actual: host instanceof IpcHost ? 'tui' : 'plain', requested: config.frontEnd },
    },
    // The machine as it is right now, not as it was at boot: a listener files a
    // report because something changed under them.
    probes: async () => [
      { name: 'bun', ...(await preflightBun(config.bunCmd)) },
      { name: 'ffmpeg', ...(await preflightFfmpeg(config.ffmpegCmd)) },
      { name: 'yt-dlp', ...(await preflightYtdlp(config.ytdlpCmd)) },
    ],
    // Only the plain host leaves the terminal free. The TUI client holds it in
    // raw mode and keeps drawing, so an editor spawned into it would fight it
    // for the screen — there, the path is the affordance.
    openEditor:
      host instanceof IpcHost
        ? (path) => {
            host.info(`open it in your editor: ${path}`)
            return Promise.resolve()
          }
        : spawnEditor,
    // The only place the real clipboard, browser and gh are wired in. Every one
    // of them is required on ReportDeps with no default, so a test cannot write
    // a clipboard or file an issue by forgetting one.
    deliver: {
      hasBrowser: () => canOpenBrowser(process.env),
      copy: (text) => copyToClipboard(text, { spawn: spawnClipboard }),
      openUrl: openInBrowser,
      ghReady: () => ghReady(runGh),
      ghCreate: (draft) => createIssueWithGh(draft, runGh),
    },
    ...(online !== null && { guide: online }),
    model: config.model,
  }
  const reportRecall = (kind: 'bug' | 'feature'): ReportSession => startReport(reportDeps, kind)

  // The crash sentinel's follow-up (spec 10 §3.2-C): murmur raised the lost run
  // itself, so it writes the description too — a boot later, the listener has
  // no memory of it to draw on — and the evidence is THAT run's log window, not
  // this boot's first few lines. It goes out through the same deps as a typed
  // /bug, delivery included, so both roads reach GitHub the same way.
  //
  // Pre-broadcast on purpose: the radio has not gone on the air yet, so this is
  // the one stretch where the keyboard is free and the report floor's own
  // "never stop the program" rule has nothing to stop. The listener's answer is
  // read through the same reader the onboarding flows use, so a /quit leaves.
  if (crashed.length > 0 && online !== null && !quit.requested) {
    const found = crashed[crashed.length - 1]!
    // The dead run's own source when it recorded one; this boot's only as the
    // fallback for a sentinel written before that field existed.
    const window = readCrashWindow(found.logs ?? config.logEvidence, found, bootedAt)
    // Idempotent, and the only thing that attaches the plain host's readline:
    // a boot whose onboarding had nothing to ask has never started it, and the
    // question below would wait on a keyboard nobody is reading.
    host.start()
    await offerCrashReport({
      host,
      crashed,
      read: lineReader(host, quit),
      quit,
      startSession: () =>
        startReport(reportDeps, 'bug', { said: crashDescription(found, window), tail: window }),
    })
  }

  // Real-world material rides the real brain only (spec 13): the stub's
  // fetch returns nothing, so wiring it there would only add log lines.
  const rwt =
    online === null
      ? undefined
      : buildRwt(
          config,
          online,
          () => rwtLanguage(settings.current().language, persona),
          host,
          memory,
        )

  // The programs (spec 15) ride the real brain only: planning is a harness
  // task, and a stub run keeps its canned free talk.
  const programs =
    online === null
      ? undefined
      : new ProgramDesk({
          file: new ProgramFile({ path: config.programsPath }),
          memory,
          harness: online,
          model: config.model,
          persona: () => withLanguage(persona, settings.current().language),
          language: () => rwtLanguage(settings.current().language, persona),
          about: () => aboutSection(memory.profile()),
          taste: () => taste?.forDirector.digest() ?? '',
          ...(rwt !== undefined && { rwt }),
          rwtEnabled: () => settings.current().rwtEnabled,
          ...(host.debug !== undefined && { log: host.debug.bind(host) }),
        })

  const director = new Director({
    persona,
    brain,
    voice,
    player: engine,
    memory,
    host,
    settings: () => settings.current(),
    // The same store, handed to the reply turn so telling murmur and pressing a
    // key in /settings are one act (spec 12 §2.6).
    settingsStore: settings,
    ...(pacing !== undefined && { pacing }),
    // Recall and forgetting ride the persistent store only (spec 05-01 §2.2):
    // a stub run's canned chatter has nothing worth searching.
    ...(memory instanceof PersistentMemoryStore && { memoryOps: memory }),
    ...(music !== undefined && { music }),
    ...(steer !== undefined && { steer }),
    ...(compactor !== undefined && { compactor }),
    ...(rwt !== undefined && { rwt }),
    ...(programs !== undefined && { programs }),
    ...(setupRecall !== undefined && { setupRecall }),
    // The stock lines (spec 04 §3.6): what boot did not air itself, and the
    // in-session refresh the loop pokes once a live beat has gone out.
    ...(stock !== undefined && {
      stock: {
        owed: opener.slice(1),
        openedAtBoot: first !== undefined,
        playing: bootPlaying,
        maybeRefresh: () => void stock.maybeRefresh(),
      },
    }),
    // The taste seams (spec 14): the digest for the pack, the mounts for the
    // invitations, the background refresh, and the /sources conversation on
    // the same floor parking /setup uses.
    ...(taste !== undefined && sourcesRecall !== undefined && { taste: taste.forDirector, sourcesRecall }),
    // The one production wiring of the desktop opener: the Director has no
    // default, so this is the only place a real browser can be launched from.
    openUrl: openInBrowser,
    reportRecall,
    // The one production wiring of the updater: registry, npm and the
    // where-did-this-run-come-from check all live behind these four functions,
    // so no test can reach the network or the machine's global node_modules.
    updateRecall: () =>
      runUpdate({
        current: packageVersion(),
        latest: latestVersion,
        install: installLatest,
        isGlobal: isGlobalInstall,
        info: (text) => host.info(text),
      }),
    onVoiceAuthFailure: () => (voiceAuthDown.current = true),
  })
  onSetupQuit = () => director.requestQuit()
  onVoiceSwap = () => director.invalidateTalkAhead()

  // The settings bridge (spec 12 §2.5): the pane reads and writes through the
  // engine, and every accepted change is broadcast by the store's own event.
  if (host instanceof IpcHost) {
    host.setSettings({
      snapshot: () => ({
        values: settings.current(),
        home: resolved.home,
        voiceConfigured: resolved.ttsUrl !== '',
        musicAvailable: music !== undefined,
        ...(taste !== undefined && { sources: taste.lines() }),
      }),
      apply: (patch) => settings.set(patch),
    })
    settings.onChange(() => host.sendSettings())
    // The client usually attached before the bridge existed: push it the state.
    host.sendSettings()
  }

  // SIGINT handover: the Director's quiesce replaces the onboarding latch on
  // adjacent lines, so no stretch of the boot is left with the bare default.
  offOnboardingSigint()
  const offSigint = escalatingSigint(
    host,
    () => {
      director.requestQuit()
      void engine.stop()
    },
    disarm,
  )

  await voice.start()
  // How long the room was empty (spec 10 §3.7.3), for a front-end that greets
  // the absence. A stub run keeps no history, so it has none to report.
  const away = memory instanceof PersistentMemoryStore ? memory.awaySeconds() : undefined
  host.banner(personaLine(persona), {
    brain: config.brain,
    voice: resolved.voice,
    ...(away !== undefined && { away }),
  })
  // The startup notify bubble (spec 10 §3.7.5): fetched off the boot path and
  // never awaited. The text also lands in the log so scrollback keeps it — on
  // the plain host that line is the whole feature. MURMUR_NOTICES_URL points a
  // smoke at a scratch feed; without one a stub run stays fully offline. The
  // logged line keeps the whole hint — the bubble may have to cut a long url.
  const noticesUrl = process.env.MURMUR_NOTICES_URL
  if (online !== null || noticesUrl !== undefined) {
    host.onDismiss?.((id) => dismissNotice(id))
    void runNotices({
      current: packageVersion(),
      ...(noticesUrl !== undefined && { url: noticesUrl }),
      show: (bubble) => {
        host.info(bubble.hint === undefined ? bubble.text : `${bubble.text} (${bubble.hint})`)
        host.bubble?.(bubble)
      },
    })
  }
  // Recorded only now (spec 04 §3.6): the beat has been audible since boot, but
  // admitting it any earlier would have moved the store's own last-on-air and
  // away readings, which the banner and the opening fact above are built on.
  if (first !== undefined) {
    host.onRadioSegment(first.text)
    memory.record({ role: 'radio', text: first.text })
  }
  try {
    // A Ctrl-C during the bed pull or voice start fired the latch with nobody
    // left to read it: honor it here instead of going on the air.
    if (!quit.requested) await director.run(maxSegments)
    // The broadcast ended on its own terms — a thrown one never reaches here,
    // and leaves its sentinel for the next boot to find.
    disarm()
  } finally {
    // The sign-off (spec 04 §3.6): the farewell plays over the ducked bed while
    // the compaction flush runs alongside it, so the wait the listener feels is
    // the farewell's own length rather than both in series. The SIGINT handler
    // is still armed here on purpose — a second Ctrl-C cuts it and exits.
    cutFarewell = () => void engine.stop()
    await signOff({
      clip: stock?.farewell() ?? null,
      player: engine,
      flush: () => compactor?.flush() ?? Promise.resolve(),
      log: (m) => host.debug?.(m),
    })
    cutFarewell = () => {}
    offSigint()
    // Frames stop before the graph they read does.
    viz?.stop()
    await engine.aclose()
    // Remember where the bed was (spec 03-04 resume) — stopBed froze it inside
    // aclose. Best-effort: an fs failure costs only next boot's continuity.
    const bedPos = engine.bedPosition()
    if (bedPos !== null) {
      try {
        writeBedPosition(bedCacheDir, { track: basename(bedPos.track), offsetS: bedPos.offsetS })
      } catch {
        // never mask the shutdown
      }
    }
    await voice.close()
    host.info('stopped cleanly.')
    await closeFrontEnd()
  }
}
