export function stagePr(cardId, options = {}) {
  return {
    ok: true,
    cardId,
    branchName: `trm/${cardId}`,
    testFilePath: `test/trm-${cardId}.test.mjs`,
    dryRun: Boolean(options?.dryRun)
  };
}
