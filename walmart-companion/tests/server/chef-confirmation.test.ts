import { describe, expect, it } from 'vitest';
import { classifyTurn } from '../../server/chef/confirmation.ts';
import {
  AGREEMENT_WINDOW_MS,
  createChefSession,
  nextSeq,
  noteAssistantReply,
  noteUserTurn,
  openNewProposal,
  type ChefSession,
  type StoredProposal,
} from '../../server/chef/session.ts';

const SPOKE = { status: 'completed', spoke: true, calledTools: false };

function propose(session: ChefSession, id: string): StoredProposal {
  return openNewProposal(session, { id, kind: 'meal-plan', summary: id, ops: [], fingerprint: '', before: [] });
}

describe('spoken confirmation protocol', () => {
  it('treats a yes with a change as a revision, not approval', () => {
    expect(classifyTurn('Yes.')).toBe('affirm');
    expect(classifyTurn('Yes, but change the second one.')).toBe('other');
    expect(classifyTurn('yeah, make it two batches')).toBe('other');
    expect(classifyTurn('No, leave it.')).toBe('reject');
  });

  it('authorizes only the proposal Chef just finished presenting', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteUserTurn(session, 'yes');
    expect(proposal.authorizedTurnId).toBeUndefined();

    const again = propose(session, 'mp_two');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes');
    expect(again.authorizedTurnId).toBeDefined();
    expect(proposal.superseded).toBe(true);
    expect(proposal.authorizedTurnId).toBeUndefined();
  });

  it('ignores a yes that answers a later question', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'what is in the second one?');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes');
    expect(proposal.authorizedTurnId).toBeUndefined();
  });

  it('does not count a reply that only called tools as the presentation', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, { status: 'completed', spoke: true, calledTools: true });
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes please');
    expect(proposal.authorizedTurnId).toBeDefined();
  });

  it('does not treat an interrupted presentation as presented', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, { status: 'cancelled', spoke: true, calledTools: false });
    noteUserTurn(session, 'yes');
    expect(proposal.authorizedTurnId).toBeUndefined();
  });

  it('orders a late voice transcript by when the audio was committed', () => {
    const session = createChefSession();
    const earlyYes = nextSeq(session);
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes', { seq: earlyYes });
    expect(proposal.authorizedTurnId).toBeUndefined();

    const answer = nextSeq(session);
    noteUserTurn(session, 'yes', { seq: answer });
    expect(proposal.authorizedTurnId).toBeDefined();
  });

  it('lets a late transcript of the request leave the new proposal alone', () => {
    const session = createChefSession();
    const request = nextSeq(session);
    const proposal = propose(session, 'mp_one');
    noteUserTurn(session, 'add the second one, no wait, the first', { seq: request });
    expect(proposal.rejected).toBeUndefined();
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'sure');
    expect(proposal.authorizedTurnId).toBeDefined();
  });

  it('refuses an uncertain transcript and a delayed yes', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes', { uncertain: true });
    expect(proposal.authorizedTurnId).toBeUndefined();

    const late = propose(session, 'mp_two');
    const presentedAt = Date.now();
    noteAssistantReply(session, SPOKE, presentedAt);
    noteUserTurn(session, 'yes', { now: presentedAt + AGREEMENT_WINDOW_MS + 1 });
    expect(late.authorizedTurnId).toBeUndefined();
  });

  it('revokes on a change of mind and declines on a refusal', () => {
    const session = createChefSession();
    const proposal = propose(session, 'mp_one');
    noteAssistantReply(session, SPOKE);
    noteUserTurn(session, 'yes');
    expect(proposal.authorizedTurnId).toBeDefined();
    noteUserTurn(session, 'actually wait');
    expect(proposal.authorizedTurnId).toBeUndefined();
    noteUserTurn(session, 'no');
    expect(proposal.rejected).toBe(true);
  });

  it('keeps a running write reconcilable when a new proposal arrives', () => {
    const session = createChefSession();
    const running = propose(session, 'mp_one');
    running.unknown = true;
    const next = propose(session, 'mp_two');
    expect(running.superseded).toBeUndefined();
    expect(next.superseded).toBeUndefined();
  });
});
