import { createHash } from 'node:crypto';
import { isFixtureId } from './fixture-profiles.mjs';
import { readTrace, startedDirectly } from './qsr-exposure.mjs';

const customerLimit = 10;
const providerLimit = 3;
const minimumCustomers = 3;
const minimumOperators = 2;
const routeStates = ['adequate', 'inadequate', 'unavailable', 'unknown'];
const fundingStates = ['existing-btc', 'fiat-conversion', 'incentive', 'unknown'];

function require(condition, message) {
  if (!condition) throw new Error(message);
}

function hasFields(row, fields) {
  return row && typeof row === 'object' && !Array.isArray(row) &&
    Object.keys(row).length === fields.length && fields.every((field) => Object.hasOwn(row, field));
}

function isDigest(value) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

function isPositiveDecimal(value) {
  return typeof value === 'string' && /^[1-9][0-9]*$/.test(value);
}

export function pinDiscoveryOffer(offer) {
  require(hasFields(offer, ['profileId', 'taskClass', 'termsSha256', 'allocationAtoms', 'priceSats']), 'Expected one concrete offer');
  const { profileId, taskClass, termsSha256, allocationAtoms, priceSats } = offer;
  require(isFixtureId(profileId) && isFixtureId(taskClass) && isDigest(termsSha256) &&
    isPositiveDecimal(allocationAtoms) && isPositiveDecimal(priceSats), 'Invalid offer profile, terms, allocation or price');
  const canonical = ['qsr-discovery-offer', 1, profileId, taskClass, termsSha256, allocationAtoms, priceSats];
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function claimInterview(id, seen) {
  require(isFixtureId(id) && !seen.has(id), 'Invalid or repeated interview alias');
  seen.add(id);
}

function customerEvidence(rows, offerPin) {
  const seen = new Set();
  const counts = {
    interviews: rows.length, priorTask: 0, absentPriorTask: 0, unknownPriorTask: 0,
    adequateExistingRoute: 0, adequateFreeRoute: 0, unresolvedExistingRoutes: 0,
    exactOfferShown: 0, otherOfferShown: 0, offerNotShown: 0,
    declinedExactOffer: 0, undecidedExactOffer: 0, affirmativeExactOffer: 0,
    unknownTaskAmongAffirmative: 0, unresolvedAlternativesAmongAffirmative: 0, subsidizedUnmetIntent: 0,
    unmetNeedAtExactPrice: 0,
    unmetNeedFundingIntent: { 'existing-btc': 0, 'fiat-conversion': 0, unknown: 0 },
  };
  for (const row of rows) {
    require(hasFields(row, ['interviewId', 'priorTask', 'routes', 'offerSha256', 'choice', 'fundingIntent']),
      'Expected a normalized customer interview');
    const { interviewId, priorTask, routes, offerSha256, choice, fundingIntent } = row;
    claimInterview(interviewId, seen);
    require(['present', 'absent', 'unknown'].includes(priorTask) &&
      hasFields(routes, ['sponsorship', 'deviceProofOfWork', 'existingNative']) &&
      Object.values(routes).every((state) => routeStates.includes(state)) && fundingStates.includes(fundingIntent),
    'Invalid customer task, alternatives or funding intent');
    require(offerSha256 === null ? choice === 'not-shown' :
      isDigest(offerSha256) && ['would-pay', 'declined', 'undecided'].includes(choice), 'Offer exposure and choice disagree');

    const states = Object.values(routes);
    const adequate = states.includes('adequate');
    const unresolved = !adequate && states.includes('unknown');
    if (priorTask === 'present') {
      counts.priorTask += 1;
      if (adequate) counts.adequateExistingRoute += 1;
      if (routes.sponsorship === 'adequate' || routes.deviceProofOfWork === 'adequate') counts.adequateFreeRoute += 1;
      if (unresolved) counts.unresolvedExistingRoutes += 1;
    } else {
      counts[priorTask === 'absent' ? 'absentPriorTask' : 'unknownPriorTask'] += 1;
    }
    if (offerSha256 !== offerPin) {
      counts[offerSha256 === null ? 'offerNotShown' : 'otherOfferShown'] += 1;
      continue;
    }
    counts.exactOfferShown += 1;
    if (choice === 'declined') counts.declinedExactOffer += 1;
    if (choice === 'undecided') counts.undecidedExactOffer += 1;
    if (choice !== 'would-pay') continue;
    counts.affirmativeExactOffer += 1;
    if (priorTask === 'absent' || adequate) continue;
    if (priorTask === 'unknown') {
      counts.unknownTaskAmongAffirmative += 1;
    } else if (unresolved) {
      counts.unresolvedAlternativesAmongAffirmative += 1;
    } else if (fundingIntent === 'incentive') {
      counts.subsidizedUnmetIntent += 1;
    } else {
      counts.unmetNeedAtExactPrice += 1;
      counts.unmetNeedFundingIntent[fundingIntent] += 1;
    }
  }
  return counts;
}

function providerEvidence(rows, offerPin, requiredAtoms) {
  const interviews = new Set();
  const operators = new Set();
  const counts = {
    interviews: rows.length, exactOfferResponses: 0, otherOfferResponses: 0, offerNotShown: 0,
    declinedExactOffer: 0, unresolvedExactOffer: 0, insufficientInventory: 0, supportedProposals: 0, independenceUnresolved: 0,
  };
  for (const row of rows) {
    require(hasFields(row, ['interviewId', 'operatorAlias', 'offerSha256', 'terms', 'availableAtoms']),
      'Expected a normalized provider interview');
    const { interviewId, operatorAlias, offerSha256, terms, availableAtoms } = row;
    claimInterview(interviewId, interviews);
    require((operatorAlias === null || isFixtureId(operatorAlias)) &&
      (offerSha256 === null || isDigest(offerSha256)) && ['deliverable', 'declined', 'unknown'].includes(terms) &&
      (availableAtoms === null || (typeof availableAtoms === 'string' && /^(0|[1-9][0-9]*)$/.test(availableAtoms))),
    'Invalid provider control, offer, terms or inventory');
    require(offerSha256 !== null || terms === 'unknown', 'Provider terms require the offer that was shown');
    if (offerSha256 !== offerPin) {
      counts[offerSha256 === null ? 'offerNotShown' : 'otherOfferResponses'] += 1;
      continue;
    }
    counts.exactOfferResponses += 1;
    if (terms === 'declined') {
      counts.declinedExactOffer += 1;
    } else if (terms === 'unknown' || availableAtoms === null) {
      counts.unresolvedExactOffer += 1;
    } else if (BigInt(availableAtoms) < requiredAtoms) {
      counts.insufficientInventory += 1;
    } else {
      counts.supportedProposals += 1;
      if (operatorAlias === null) counts.independenceUnresolved += 1;
      else operators.add(operatorAlias);
    }
  }
  return { ...counts, reportedIndependentOperatorsAtExactTerms: operators.size };
}

/** Tally one bounded discovery cohort using an exact offer and recorded interview outcomes. */
export function summarizeDiscovery(input) {
  require(hasFields(input, ['version', 'source', 'offer', 'customers', 'providers']) && input.version === 1 &&
    ['synthetic', 'interview-recorded'].includes(input.source) && Array.isArray(input.customers) &&
    input.customers.length <= customerLimit && Array.isArray(input.providers) && input.providers.length <= providerLimit,
  'Expected a version 1 discovery snapshot within the interview limits');
  const offerPin = pinDiscoveryOffer(input.offer);
  const customers = customerEvidence(input.customers, offerPin);
  const providers = providerEvidence(input.providers, offerPin, BigInt(input.offer.allocationAtoms));
  return {
    source: input.source, customers, providers,
    proposedDiscoveryFilter: {
      minimumCustomers, minimumOperators,
      countsMet: customers.unmetNeedAtExactPrice >= minimumCustomers &&
        providers.reportedIndependentOperatorsAtExactTerms >= minimumOperators,
    },
  };
}

if (startedDirectly(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const pin = args.length === 1 && args[0] === '--pin-offer';
    require(pin || args.length === 0, 'Expected no argument or --pin-offer');
    const input = await readTrace();
    const report = pin ? { offerSha256: pinDiscoveryOffer(input) } : summarizeDiscovery(input);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    process.stderr.write(`Discovery intake refused. ${error.message}\n`);
    process.exitCode = 1;
  }
}
