export async function processBatchTriage(options = {}) {
  return {
    total: Number(options?.limit) || 1,
    spikes: [],
    promotions: [],
    dryRun: Boolean(options?.dryRun)
  };
}
