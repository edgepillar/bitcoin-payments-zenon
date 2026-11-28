export const fixtureProfile = Object.freeze({
  network: 'fixture-network',
  receiver: 'fixture-provider',
});

export const fixtureFuseProfile = Object.freeze({ chainId: 'fixture-zenon-chain', owner: fixtureProfile.receiver });
export const fixtureCancelFuseProfile = Object.freeze({
  ...fixtureFuseProfile, plasmaContract: 'fixture-plasma-contract', qsrToken: 'fixture-qsr',
});

export function isFixtureId(value) {
  return typeof value === 'string' && /^fixture-[a-z0-9-]{1,60}$/.test(value);
}

export function normalizeFixtureAccountFrontier(observation) {
  if (observation?.chainId !== fixtureFuseProfile.chainId || observation.owner !== fixtureFuseProfile.owner ||
      !isFixtureId(observation.frontierId) || !Number.isSafeInteger(observation.frontierHeight) ||
      observation.frontierHeight < 1) return null;
  return Object.freeze({
    ...fixtureFuseProfile, frontierId: observation.frontierId, frontierHeight: observation.frontierHeight,
  });
}
