// OWNER: Speech team. Public API of the speech stage. Keep these signatures; add options freely.
//
//   transcribe(video)        → Transcript   (ffmpeg → whisper.cpp + DTW → energy-refined word times)
//   loadTranscript(file)     → Transcript   (.srt, .vtt, cinecap / WhisperX / ElevenLabs Scribe JSON)
//   groupWords(words, opts)  → CaptionGroup[] with every tier 'normal' (opts: + cutsMs, language)
//   heuristicEmphasis / llmEmphasis(cfg) → EmphasisProvider deciding minor / normal / key
//   direct(groups, language, opts) → same groups with a content-chosen Treatment each
//   applyFixes(words, fixes) → words with "wrong=right" phrase fixes, timing kept (agent edits)
//   formatTranscriptJson / transcriptText → what `cinecap transcribe` writes / prints
//
// Design notes: docs/speech.md.
export { transcribe, type WhisperOptions, type TranscribeReport } from './transcribe.js';
export { loadTranscript } from './load.js';
export { groupWords, type GroupWordsOptions } from './group.js';
export { heuristicEmphasis } from './emphasis.js';
export { llmEmphasis, type LlmEmphasisConfig } from './llm.js';
export { direct, directWithTrace, type DirectOptions, type DirectorTrace } from './director.js';
export {
  applyFixes,
  fillTimes,
  formatTranscriptJson,
  parseFix,
  transcriptText,
  type FixReport,
  type LooseWord,
  type TranscriptFix,
} from './edit.js';
