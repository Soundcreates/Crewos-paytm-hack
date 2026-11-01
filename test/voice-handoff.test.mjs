import assert from 'node:assert/strict';
import test from 'node:test';
import { DEMO_STORES, inferDemoStoreType, resolveVoiceHandoff } from '../frontend/src/lib/demo-store.js';

const transcriptReview = {
  source: 'sarvam_voice',
  clientTurnId: 'sarvam_hash',
  transcriptHash: 'hash',
  claims: [{ id: 'claim-1', confirmed: false }],
  managerConfirmationRequired: true,
  transcriptRolesPreserved: true,
};

test('a connected interview hands its saved transcript to onboarding review', () => {
  assert.deepEqual(resolveVoiceHandoff({
    handoff: true,
    connected: true,
    onboardingSessionId: 'onboard-1',
    voiceSessionId: 'voice-1',
    transcript: [{ role: 'user', en_text: 'Our business sells shoes.' }],
    transcriptReview,
  }), {
    action: 'review-onboarding-transcript',
    onboardingSessionId: 'onboard-1',
    voiceSessionId: 'voice-1',
  });

  assert.equal(resolveVoiceHandoff({
    handoff: true,
    connected: true,
    onboardingSessionId: 'onboard-1',
    voiceSessionId: 'voice-1',
    transcript: [{ role: 'user', en_text: 'Our business sells shoes.' }],
  }), null, 'handoff requires the backend to confirm the transcript is saved');
  assert.equal(resolveVoiceHandoff({
    handoff: true,
    connected: true,
    onboardingSessionId: 'onboard-1',
    voiceSessionId: 'voice-1',
    transcript: [],
    transcriptReview,
  }), null, 'handoff requires a user transcript');
  assert.equal(resolveVoiceHandoff({
    handoff: true,
    connected: true,
    onboardingSessionId: 'onboard-1',
    voiceSessionId: 'voice-1',
    transcript: [{ role: 'user', en_text: 'Our business sells shoes.' }],
    transcriptReview: { ...transcriptReview, managerConfirmationRequired: false },
  }), null, 'handoff requires manager review to remain explicit');
});

test('interview answers still select the matching demo catalog for all five store types', () => {
  for (const [answer, type, product] of [
    ['We make running shoes and sneakers', 'footwear', 'Stride Run One'],
    ['We sell clothing and shirts', 'clothing', 'Everyday Cotton Tee'],
    ['Our company sells bags for laptops', 'bags', 'Transit 16-inch Laptop Bag'],
    ['We build laptops and computers', 'technology', 'Aster Air 14 Laptop'],
    ['We sell leather belts', 'belts', 'Classic Leather Belt'],
  ]) {
    const result = inferDemoStoreType([{ role: 'agent', en_text: 'Do you sell shoes?' }, { role: 'user', en_text: answer }]);
    assert.equal(result, type);
    assert.equal(DEMO_STORES[result].products[0].name, product);
  }
  assert.equal(inferDemoStoreType([{ role: 'user', en_text: 'We used to sell belts.' }, { role: 'user', en_text: 'Now we make laptops.' }]), 'technology');
});

test('failed setup does not hand off, while escalation still returns to its store', () => {
  assert.equal(resolveVoiceHandoff({ handoff: true, connected: false, transcript: [], transcriptReview }), null);
  assert.equal(resolveVoiceHandoff({ handoff: false, connected: true, transcript: [], transcriptReview }), null);
  assert.deepEqual(resolveVoiceHandoff({ handoff: true, connected: true, callContext: { storeType: 'bags' }, transcript: [] }), {
    action: 'return-chief-call', storeType: 'bags',
  });
});
