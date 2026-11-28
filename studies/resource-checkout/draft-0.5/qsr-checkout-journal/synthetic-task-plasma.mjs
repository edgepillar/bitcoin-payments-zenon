import { isFixtureId } from './fixture-profiles.mjs';
import { normalizeFixtureAnchor } from './synthetic-zenon-observations.mjs';

const minFuseUnits = 10;
const plasmaPerQsr = 2_100;
const maxEffectiveFusedUnits = 100_000_000;
const priceScale = 1_000n;

export function normalizeFixtureTaskPrice(observation) {
  const anchor = normalizeFixtureAnchor(observation);
  if (!anchor || anchor.height < 1) return null;
  const { taskId, beneficiary, momentumVersion, basePlasma, nextFusionPrice, fusedUnits,
    availablePlasma, requiredFusedPlasma } = observation;
  if (!isFixtureId(taskId) || !isFixtureId(beneficiary) || momentumVersion !== 2 ||
      !Number.isSafeInteger(basePlasma) || basePlasma < 1 ||
      !Number.isSafeInteger(nextFusionPrice) || nextFusionPrice < Number(priceScale) ||
      !Number.isSafeInteger(fusedUnits) || fusedUnits < 0 || fusedUnits > maxEffectiveFusedUnits ||
      !Number.isSafeInteger(availablePlasma) || availablePlasma < 0 || availablePlasma > fusedUnits * plasmaPerQsr ||
      !Number.isSafeInteger(requiredFusedPlasma) || requiredFusedPlasma < 1) return null;
  const expected = (BigInt(basePlasma) * BigInt(nextFusionPrice) + priceScale - 1n) / priceScale;
  if (BigInt(requiredFusedPlasma) !== expected) return null;
  return Object.freeze({
    ...anchor, taskId, beneficiary, momentumVersion, basePlasma, nextFusionPrice, fusedUnits, availablePlasma, requiredFusedPlasma,
  });
}

export function taskPriceFitsLot(price, allocationUnits) {
  if (allocationUnits < minFuseUnits) return false;
  const addedUnits = Math.min(allocationUnits, maxEffectiveFusedUnits - price.fusedUnits);
  return price.availablePlasma + addedUnits * plasmaPerQsr >= price.requiredFusedPlasma;
}
