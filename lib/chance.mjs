// Display of an estimated chance. Values are stored and served at full precision; only the text is rounded, and an
// uncertain estimate is never shown as a certainty: below 1 it never reads "100%", above 0 it never reads "0%".
/** @param {number|null|undefined} p probability in [0, 1]; @param {number} digits decimals of the percentage */
export function formatChance(p, digits = 0) {
  if (p == null || !Number.isFinite(Number(p))) return '–';
  const x = Number(p), step = 10 ** -digits, text = (x * 100).toFixed(digits);
  if (x < 1 && Number(text) >= 100) return `>${(100 - step).toFixed(digits)}%`;
  if (x > 0 && Number(text) <= 0) return `<${step.toFixed(digits)}%`;
  return `${text}%`;
}

/**
 * Honest labels for a shown selection, by its strength:
 *   preference   previous rule's provisional preference (matchday-preference-2 / bball-selection-2)
 *   most-likely  most likely possible selection (most-likely-1 / bball-most-likely-1), not validated
 *   lean         most likely match result shown without a selection
 */
export function strengthLabels(strength, qualified = false) {
  const kicker = strength === 'preference' ? 'Model preference' : strength === 'most-likely' ? 'Most likely selection' : 'Most likely';
  const badge = qualified ? 'Qualifying pick' : strength === 'preference' ? 'Not yet validated' : strength === 'most-likely' ? 'Not validated' : 'Lean only';
  return {kicker, badge};
}
