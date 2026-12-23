import { createHash } from 'node:crypto';
import { fixtureCancelFuseProfile, fixtureFuseProfile, isFixtureId, normalizeFixtureAccountFrontier } from './fixture-profiles.mjs';

export function normalizeFixtureAnchor(observation) {
  if (observation?.chainId !== fixtureFuseProfile.chainId || !isFixtureId(observation.anchorId) ||
      !Number.isSafeInteger(observation.height) || observation.height < 0) return null;
  return Object.freeze({ chainId: observation.chainId, anchorId: observation.anchorId, height: observation.height });
}

export function matchesFixtureAnchor(observation, anchor) {
  return observation?.chainId === anchor.chainId && observation.anchorId === anchor.anchorId &&
    observation.height === anchor.height;
}

export function matchingEligibilityHeight(observation, intent) {
  if (observation?.chainId !== intent.chainId) return null;
  const { contract, entry } = observation;
  if (contract?.method !== 'Fuse' || contract?.state !== 'applied' ||
      contract?.fuseId !== intent.fuseId || entry?.id !== intent.fuseId ||
      entry?.owner !== intent.owner || entry?.beneficiary !== intent.beneficiary ||
      entry?.allocationUnits !== intent.allocationUnits) return null;
  const { eligibleHeight } = entry;
  return Number.isSafeInteger(eligibleHeight) && eligibleHeight > 0 ? eligibleHeight : null;
}

export function matchingFusionHeight(observation, order, observedEligibleHeight) {
  if (observation?.chainId !== fixtureFuseProfile.chainId) return null;
  const { entry, height } = observation;
  if (entry?.id !== order.fuseId || entry?.owner !== fixtureFuseProfile.owner ||
      entry?.beneficiary !== order.beneficiary || entry?.allocationUnits !== order.allocationUnits ||
      entry?.eligibleHeight !== observedEligibleHeight) return null;
  return Number.isSafeInteger(height) && height >= 0 ? height : null;
}

export function matchingReturnSend(observation, intent, eligibleHeight) {
  if (observation?.chainId !== intent.chainId) return null;
  const { contract, returnSend, height } = observation;
  if (contract?.method !== 'CancelFuse' || contract?.state !== 'applied' ||
      contract?.id !== intent.cancelId || contract?.fuseId !== intent.fuseId || contract?.owner !== intent.owner ||
      !Number.isSafeInteger(contract?.height) || contract.height < eligibleHeight ||
      !Number.isSafeInteger(height) || height < contract.height) return null;
  if (returnSend?.cancelId !== intent.cancelId || returnSend?.source !== fixtureCancelFuseProfile.plasmaContract ||
      returnSend?.recipient !== intent.owner || returnSend?.token !== fixtureCancelFuseProfile.qsrToken ||
      returnSend?.allocationUnits !== intent.allocationUnits || !isFixtureId(returnSend?.id) ||
      [intent.cancelId, intent.fuseId].includes(returnSend.id)) return null;
  return { returnId: returnSend.id, cancelHeight: contract.height };
}

export function matchingSpendableReturn(observation, intent, send) {
  const { returnSend, receive, height } = observation;
  if (receive?.state !== 'spendable' || receive?.returnId !== returnSend.id || receive?.owner !== intent.owner ||
      receive?.token !== returnSend.token || receive?.allocationUnits !== returnSend.allocationUnits ||
      !isFixtureId(receive?.id) || [intent.cancelId, intent.fuseId, returnSend.id].includes(receive.id) ||
      !Number.isSafeInteger(receive?.height) || receive.height < send.cancelHeight || receive.height > height) return null;
  return { ...send, receiveId: receive.id, receiveHeight: receive.height };
}

function publicationFields(observation) {
  const { payloadSha256, accountFrontier } = observation;
  const fields = {};
  if (payloadSha256 !== undefined) {
    if (typeof payloadSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(payloadSha256)) return null;
    fields.payloadSha256 = payloadSha256;
  }
  if (accountFrontier !== undefined) {
    const frontier = normalizeFixtureAccountFrontier(accountFrontier);
    if (!frontier) return null;
    fields.accountFrontier = frontier;
  }
  return fields;
}

/** Project one applied Fuse and its fusion entry at the current anchor. */
export function projectFixtureFusion(observation, fuseId, anchor) {
  if (!matchesFixtureAnchor(observation, anchor)) return null;
  const { beneficiary, allocationUnits } = observation.entry ?? {};
  if (!isFixtureId(beneficiary) || !Number.isSafeInteger(allocationUnits) || allocationUnits < 1) return null;
  const { owner } = fixtureFuseProfile;
  const eligibleHeight = matchingEligibilityHeight(observation, {
    ...fixtureFuseProfile, fuseId, beneficiary, allocationUnits,
  });
  const publication = publicationFields(observation);
  if (eligibleHeight === null || !publication) return null;
  return Object.freeze({
    ...anchor, ...publication,
    contract: Object.freeze({ method: 'Fuse', state: 'applied', fuseId }),
    entry: Object.freeze({ id: fuseId, owner, beneficiary, allocationUnits, eligibleHeight }),
  });
}

/** Project one applied CancelFuse, its refund send and an optional receive at the current anchor. */
export function projectFixtureCancellation(observation, cancelId, anchor) {
  if (!matchesFixtureAnchor(observation, anchor)) return null;
  const { fuseId } = observation.contract ?? {};
  const { allocationUnits } = observation.returnSend ?? {};
  const { owner, plasmaContract, qsrToken } = fixtureCancelFuseProfile;
  if (!isFixtureId(fuseId) || fuseId === cancelId || !Number.isSafeInteger(allocationUnits) || allocationUnits < 1) return null;
  const intent = { ...fixtureCancelFuseProfile, fuseId, cancelId, allocationUnits };
  const send = matchingReturnSend(observation, intent, 1);
  const publication = publicationFields(observation);
  if (!send || !publication) return null;
  const { returnId, cancelHeight } = send;
  let receive;
  if (observation.receive != null) {
    const spendable = matchingSpendableReturn(observation, intent, send);
    const receivePublication = publicationFields(observation.receive);
    if (!spendable || !receivePublication) return null;
    receive = Object.freeze({
      id: spendable.receiveId, returnId, owner, token: qsrToken, allocationUnits,
      height: spendable.receiveHeight, state: 'spendable', ...receivePublication,
    });
  }
  return Object.freeze({
    ...anchor, ...publication,
    contract: Object.freeze({ method: 'CancelFuse', state: 'applied', id: cancelId, fuseId, owner, height: cancelHeight }),
    returnSend: Object.freeze({ id: returnId, cancelId, source: plasmaContract, recipient: owner, token: qsrToken, allocationUnits }),
    ...(receive ? { receive } : {}),
  });
}

function confirmsAtAnchor(detail, anchor) {
  return Number.isSafeInteger(detail?.momentumHeight) && detail.momentumHeight > 0 &&
    detail.momentumHeight <= anchor.height && isFixtureId(detail.momentumHash) &&
    detail.numConfirmations === anchor.height - detail.momentumHeight + 1 &&
    (detail.momentumHeight < anchor.height || detail.momentumHash === anchor.anchorId);
}

export function projectFixtureBuyerReceive(view, incomingId, anchor) {
  if (!matchesFixtureAnchor(view?.anchor, anchor) ||
      !matchesFixtureAnchor(view.send, anchor) || !matchesFixtureAnchor(view.receive, anchor)) return null;
  const { block: send } = view.send;
  const { block: receive } = view.receive;
  const credit = receive?.confirmationDetail;
  const { fusedPlasma, workDifficulty, creditedZnnAtoms } = view;
  const amountAtoms = '100000000';
  if (!confirmsAtAnchor(send?.confirmationDetail, anchor) || !confirmsAtAnchor(credit, anchor) ||
      send.confirmationDetail.momentumHeight >= credit.momentumHeight ||
      !isFixtureId(incomingId) || send.hash !== incomingId || send.blockType !== 2 ||
      !isFixtureId(send.toAddress) || send.tokenStandard !== 'fixture-znn' || send.amount !== amountAtoms ||
      !isFixtureId(receive.hash) || receive.hash === incomingId || receive.blockType !== 3 ||
      receive.address !== send.toAddress || receive.fromBlockHash !== incomingId ||
      receive.pairedAccountBlock?.hash !== incomingId || receive.pairedAccountBlock.toAddress !== send.toAddress ||
      receive.pairedAccountBlock.tokenStandard !== send.tokenStandard || receive.pairedAccountBlock.amount !== amountAtoms ||
      creditedZnnAtoms !== amountAtoms ||
      !Number.isSafeInteger(fusedPlasma) || fusedPlasma < 0 || !Number.isSafeInteger(workDifficulty) || workDifficulty < 0) return null;
  return Object.freeze({
    ...anchor, incomingId, incomingHeight: send.confirmationDetail.momentumHeight, beneficiary: send.toAddress,
    receiveId: receive.hash, receiveHeight: credit.momentumHeight, receiveMomentumId: credit.momentumHash,
    amountAtoms, fusedPlasma, workDifficulty,
  });
}

/** Project one confirmed block of the provider account at the current anchor, and whether its contract call was rejected. */
export function projectFixtureAccountBlock(observation, blockId, anchor) {
  if (!matchesFixtureAnchor(observation, anchor) || observation.owner !== fixtureFuseProfile.owner || !isFixtureId(blockId)) return null;
  const { id, accountHeight, momentumHeight, rejected } = observation.block ?? {};
  if (id !== blockId || !Number.isSafeInteger(accountHeight) || accountHeight < 1 ||
      !Number.isSafeInteger(momentumHeight) || momentumHeight < 1 || momentumHeight > anchor.height ||
      !['undefined', 'boolean'].includes(typeof rejected)) return null;
  const block = Object.freeze({ id, accountHeight, momentumHeight, ...(rejected ? { rejected } : {}) });
  return Object.freeze({ ...anchor, owner: observation.owner, block });
}

export function normalizeFixtureObserverIds(ids) {
  if (!Array.isArray(ids) || ids.length !== 2 || !isFixtureId(ids[0]) ||
      !isFixtureId(ids[1]) || ids[0] === ids[1]) return null;
  return Object.freeze([...ids].sort());
}

// A successful read is bound to its immutable projected facts. A JSON copy of
// those facts is only an ordinary observation. The journal checks its own anchor.
const agreements = new WeakMap();
const projections = new Map([
  ['Fuse', projectFixtureFusion], ['CancelFuse', projectFixtureCancellation], ['BuyerReceive', projectFixtureBuyerReceive],
  ['AccountBlock', projectFixtureAccountBlock],
]);

export function createSyntheticAgreementReader({ operation, readFixtureAnchor, readers }) {
  const observerIds = normalizeFixtureObserverIds(Array.isArray(readers) && readers.map((reader) => reader?.id));
  const normalize = projections.get(operation);
  if (!observerIds || typeof readFixtureAnchor !== 'function' || !normalize) {
    throw new TypeError('An operation, a fixture anchor reader and two distinct fixture observer IDs are required');
  }
  const [readFirst, readSecond] = readers.map(({ read }) => read);
  if (typeof readFirst !== 'function' || typeof readSecond !== 'function' || readFirst === readSecond) {
    throw new TypeError('Two distinct fixture reader callbacks are required');
  }
  return function readFixtureAgreement(operationId) {
    if (!isFixtureId(operationId)) return undefined;
    try {
      const anchor = normalizeFixtureAnchor(readFixtureAnchor());
      if (!anchor) return undefined;
      const first = normalize(readFirst(operationId), operationId, anchor);
      const second = normalize(readSecond(operationId), operationId, anchor);
      if (!first || !second || !matchesFixtureAnchor(readFixtureAnchor(), anchor)) return undefined;
      const evidence = JSON.stringify(first);
      if (evidence !== JSON.stringify(second)) return undefined;
      const receipt = Object.freeze({
        ...anchor, operation, operationId, observerIds, evidenceSha256: createHash('sha256').update(evidence).digest('hex'),
      });
      agreements.set(first, receipt);
      return first;
    } catch {
      return undefined;
    }
  };
}

export function readFixtureObservationAgreement(observation, { operation, operationId, observerIds, readFixtureAnchor }) {
  const receipt = agreements.get(observation);
  if (!receipt || receipt.operation !== operation || receipt.operationId !== operationId ||
      receipt.observerIds[0] !== observerIds[0] || receipt.observerIds[1] !== observerIds[1]) return null;
  try {
    return matchesFixtureAnchor(readFixtureAnchor(), receipt) ? receipt : null;
  } catch {
    return null;
  }
}
