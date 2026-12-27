/** Objective comparison and exclusion rules shared by planning and the desktop inbox. */
export function normalizedObjective(text: string) {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

interface SuggestionCandidate {
  objective: string;
  held?: boolean | undefined;
}

interface SuggestionExclusions<T extends SuggestionCandidate = SuggestionCandidate> {
  skipped?: readonly { objective: string }[];
  instructions?: readonly { kind: string; text: string; held?: boolean | undefined }[];
  candidates?: readonly T[];
}

/** Exact exclusions applied before offering or previewing a suggestion. */
export function excludedSuggestionObjectives(round?: SuggestionExclusions) {
  return new Set([
    ...(round?.skipped ?? []).map((entry) => normalizedObjective(entry.objective)),
    ...(round?.instructions ?? [])
      .filter((note) => note.kind === "skip" && !note.held)
      .map((note) => normalizedObjective(note.text)),
    ...(round?.candidates ?? [])
      .filter((item) => item.held)
      .map((item) => normalizedObjective(item.objective)),
  ]);
}

export function selectableSuggestions<T extends SuggestionCandidate>(
  round?: SuggestionExclusions<T>,
): T[] {
  const excluded = excludedSuggestionObjectives(round);
  return (round?.candidates ?? []).filter(
    (item) => !excluded.has(normalizedObjective(item.objective)),
  );
}
