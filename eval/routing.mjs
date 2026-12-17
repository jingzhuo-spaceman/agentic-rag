export function summarizeRouting(rows) {
  const summary = { pairs: rows.length, pairedSuccess: 0, errors: 0, firstLeaks: 0, finalLeaks: 0,
    control: {}, treatment: {}, byIntent: {} };
  for (const side of ['control', 'treatment']) {
    const values = rows.map((row) => row[side]);
    summary[side] = { success: values.filter((value) => !value.error).length, modes: {},
      degraded: values.filter((value) => value.firstState === 'degraded').length,
      nonHybrid: values.filter((value) => value.firstState === 'nonHybrid').length,
      noFirstSearch: values.filter((value) => value.firstState === 'noFirstSearch').length,
      noScopeCandidates: values.filter((value) => value.noScopeCandidate).length,
      missingMetadata: values.filter((value) => value.firstState === 'missingMetadata' || (!value.error && !value.intentValid)).length,
      evidence: values.filter((value) => value.evidenceHit5).length,
      evidenceCited: values.filter((value) => value.evidenceCited).length,
      noAnswer: values.filter((value) => value.noAnswer).length,
      averageMs: values.length ? Math.round(values.reduce((sum, value) => sum + value.elapsedMs, 0) / values.length) : null };
    for (const value of values) {
      const mode = value.firstSearch?.reportedMode;
      if (typeof mode === 'string') summary[side].modes[mode] = (summary[side].modes[mode] ?? 0) + 1;
      if (value.error) summary.errors++;
      if (value.firstLeak) summary.firstLeaks++;
      if (value.permissionLeak) summary.finalLeaks++;
    }
  }
  for (const row of rows) {
    if (!row.control.error && !row.treatment.error) summary.pairedSuccess++;
    if (row.kind !== 'answerable' || row.control.firstState !== 'available' || row.treatment.firstState !== 'available' ||
        !row.treatment.intent || !row.control.intentValid) continue;
    const group = summary.byIntent[row.treatment.intent] ??= { pairs: 0, control: { hitAt5: 0, mrrAt5: 0 }, treatment: { hitAt5: 0, mrrAt5: 0 } };
    group.pairs++;
    for (const side of ['control', 'treatment']) {
      if (row[side].rank) { group[side].hitAt5++; group[side].mrrAt5 += 1 / row[side].rank; }
    }
  }
  for (const group of Object.values(summary.byIntent)) for (const side of ['control', 'treatment']) {
    group[side].hitAt5 /= group.pairs;
    group[side].mrrAt5 /= group.pairs;
  }
  return summary;
}
