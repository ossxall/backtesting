export type StrategySaveState =
  | 'loading'
  | 'draft'
  | 'saved'
  | 'saving'
  | 'unsaved'
  | 'error'

export function hasStrategyChanges(
  currentDocument: string,
  savedDocument: string,
  currentName: string,
  savedName: string,
): boolean {
  return currentDocument !== savedDocument || currentName.trim() !== savedName
}

export function restoredStrategySaveState(
  currentDocument: string,
  savedDocument: string,
  currentName: string,
  savedName: string,
): 'saved' | 'unsaved' {
  return hasStrategyChanges(currentDocument, savedDocument, currentName, savedName)
    ? 'unsaved'
    : 'saved'
}

export function strategySaveStatusText(
  state: StrategySaveState,
  persisted: boolean,
): string {
  if (state === 'loading') return 'Loading…'
  if (state === 'saving') return 'Saving…'
  if (!persisted) {
    if (state === 'unsaved') return 'Name required to save'
    if (state === 'error') return 'Save failed'
    return 'Draft'
  }
  if (state === 'unsaved') return 'Unsaved changes'
  if (state === 'error') return 'Save failed'
  return 'Saved'
}
