'use strict';
// M1 pure calculation. Inputs MUST come from trusted backend records, never a client.
const MAX = 10000;
function integer(n, min, max, label) {
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error('Invalid '+label);
  return n;
}
function splitFare({farePaise, platformBps, agentBps, channel}) {
  integer(farePaise, 1, Number.MAX_SAFE_INTEGER, 'fare');
  integer(platformBps,0,MAX,'platform rate'); integer(agentBps,0,MAX,'agent rate');
  if (!['online','agent_counter','owner_counter'].includes(channel)) throw Error('Invalid channel');
  if (channel !== 'agent_counter' && agentBps !== 0) throw Error('Agent rate not allowed for this channel');
  if (platformBps + agentBps > MAX) throw Error('Commission exceeds fare');
  const share = bps => Number(BigInt(farePaise)*BigInt(bps)/10000n);
  const platformPaise=share(platformBps), agentPaise=share(agentBps);
  return Object.freeze({farePaise,platformBps,agentBps,channel,platformPaise,agentPaise,ownerPaise:farePaise-platformPaise-agentPaise});
}
function agentRate({membership, assignment, busMapping, operator, policy}) {
  if (!membership || membership.kind !== 'agent' || membership.active !== true || typeof membership.uid !== 'string' || !membership.uid) throw Error('Agent inactive');
  if (!operator || operator.active !== true || !operator.ownerId || !busMapping || busMapping.active !== true || busMapping.ownerId !== operator.ownerId) throw Error('Bus not assigned to active operator');
  if (!assignment || assignment.active !== true || assignment.agentUid !== membership.uid || assignment.ownerId !== operator.ownerId) throw Error('Agent not assigned');
  if (!policy || policy.active !== true || policy.ownerId !== operator.ownerId || typeof policy.version !== 'string' || !policy.version) throw Error('Missing active policy');
  return Object.freeze({ownerId:operator.ownerId,agentUid:membership.uid,policyVersion:policy.version,platformBps:integer(policy.platformBps,0,MAX,'platform rate'),agentBps:integer(assignment.agentBps ?? policy.defaultAgentBps,0,MAX,'agent rate')});
}
module.exports={splitFare,agentRate};
