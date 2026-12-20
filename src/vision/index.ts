// OWNER: Vision team. Public API of the vision stage. Keep these signatures; add options freely.
//
//   probeVideo(path)                      → VideoInfo (display size after rotation, fps, duration, audio)
//   analyzeScene(path, opts)              → SceneAnalysis (faces every 100 ms via YuNet, cuts, OKLab palette,
//                                           base/accent caption colours); cached in ~/.cache/cinecap/scenes
//   chooseRegions(groups, scene, preset)  → Region[] index-aligned with groups
//   computeMattes(path, spans, opts)      → MatteRef (MODNet person mattes inside spans, cached file)
//   openMattes(ref, opts)                 → MatteSource (sync, interpolated in time, thin props removed)
export { probeVideo } from './probe.js';
export { analyzeScene, type AnalyzeOptions } from './analyze.js';
export { AVOID_ALL, chooseRegions, parseAvoid, planCaptionPlacement, type AutoOptions, type AvoidSet } from './regions.js';
export { computeMattes, openMattes, type MatteOptions, type OpenMattesOptions } from './matte.js';
