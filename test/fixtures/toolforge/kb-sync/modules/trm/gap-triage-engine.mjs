export async function evaluateActionCard(cardData, options = {}) {
  const id = cardData?.id || 'spike';
  return {
    ok: true,
    cardId: id,
    rfcFilename: `${id}-spike.md`,
    rfcPath: `wiki/research/${id}-spike.md`,
    dryRun: Boolean(options?.dryRun)
  };
}
