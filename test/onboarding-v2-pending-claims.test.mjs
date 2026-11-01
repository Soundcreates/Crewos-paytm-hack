import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { after, test } from 'node:test';
import { createOnboardingV2Controller } from '../backend/src/controllers/onboarding-v2-controller.mjs';
import { createFoundationRepository } from '../backend/src/repositories/foundation-repository.mjs';
import { createOnboardingV2Service } from '../backend/src/services/onboarding-v2.mjs';

const db = new DatabaseSync(':memory:');
db.exec(`
  PRAGMA foreign_keys = ON;
  CREATE TABLE onboarding_sessions (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    current_profile_version INTEGER NOT NULL DEFAULT 0,
    UNIQUE(org_id,id)
  );
  CREATE TABLE onboarding_turns (
    id TEXT PRIMARY KEY,
    org_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    client_turn_id TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(org_id,session_id,client_turn_id),
    FOREIGN KEY(org_id,session_id) REFERENCES onboarding_sessions(org_id,id)
  );
`);

const repository = createFoundationRepository({
  all: (sql, ...params) => db.prepare(sql).all(...params),
  get: (sql, ...params) => db.prepare(sql).get(...params) || null,
  run: (sql, ...params) => db.prepare(sql).run(...params),
});
const service = createOnboardingV2Service({
  repository,
  transaction: callback => callback(),
  newId: () => 'unused',
  timestamp: () => '2026-01-01T00:00:00.000Z',
});

function insertSession(id, orgId, profileVersion) {
  db.prepare('INSERT INTO onboarding_sessions(id,org_id,current_profile_version) VALUES(?,?,?)').run(id,orgId,profileVersion);
}

function insertTurn({ id, orgId, sessionId, clientTurnId, createdAt, profileVersion, claims }) {
  db.prepare(`INSERT INTO onboarding_turns(id,org_id,session_id,client_turn_id,request_hash,response_json,created_at)
    VALUES(?,?,?,?,?,?,?)`).run(id,orgId,sessionId,clientTurnId,'hash',JSON.stringify({profileVersion,claims}),createdAt);
}

insertSession('session-a','org-a',2);
insertSession('session-c','org-a',2);
insertSession('session-b','org-b',2);
insertTurn({
  id:'turn-old',orgId:'org-a',sessionId:'session-a',clientTurnId:'sarvam_old',createdAt:'2026-01-01T00:00:00.000Z',profileVersion:2,
  claims:[{id:'old',fieldPath:'business.name',value:'Old proposal',confirmed:false}],
});
insertTurn({
  id:'turn-latest',orgId:'org-a',sessionId:'session-a',clientTurnId:'sarvam_latest',createdAt:'2026-01-02T00:00:00.000Z',profileVersion:2,
  claims:[
    {id:'pending',fieldPath:'business.description',value:'Current proposal',confirmed:false},
    {id:'confirmed',fieldPath:'business.name',value:'Confirmed value',confirmed:true},
  ],
});
insertTurn({
  id:'turn-other-session',orgId:'org-a',sessionId:'session-c',clientTurnId:'sarvam_other_session',createdAt:'2026-01-03T00:00:00.000Z',profileVersion:2,
  claims:[{id:'cross-session',fieldPath:'business.name',value:'Wrong session',confirmed:false}],
});
insertTurn({
  id:'turn-other-org',orgId:'org-b',sessionId:'session-b',clientTurnId:'sarvam_other_org',createdAt:'2026-01-04T00:00:00.000Z',profileVersion:2,
  claims:[{id:'cross-org',fieldPath:'business.name',value:'Wrong org',confirmed:false}],
});
insertTurn({
  id:'turn-non-sarvam',orgId:'org-a',sessionId:'session-a',clientTurnId:'voice_sarvam_latest',createdAt:'2026-01-05T00:00:00.000Z',profileVersion:2,
  claims:[{id:'not-sarvam-prefix',fieldPath:'business.name',value:'Wrong prefix',confirmed:false}],
});

after(() => db.close());

test('foundation query selects only the latest Sarvam turn in the requested org and session', () => {
  const latest = repository.findLatestSarvamOnboardingTurn('org-a','session-a');
  assert.equal(latest.client_turn_id,'sarvam_latest');
  assert.deepEqual(JSON.parse(latest.response_json).claims.map(claim => claim.id),['pending','confirmed']);
  assert.equal(repository.findLatestSarvamOnboardingTurn('org-b','session-a'),null);
});

test('pending voice claims returns only unconfirmed claims at the current profile version', async () => {
  assert.deepEqual(await service.pendingVoiceClaims('org-a','session-a'),{
    claims:[{id:'pending',fieldPath:'business.description',value:'Current proposal',confirmed:false}],
    profileVersion:2,
  });

  db.prepare('UPDATE onboarding_sessions SET current_profile_version=3 WHERE org_id=? AND id=?').run('org-a','session-a');
  assert.deepEqual(await service.pendingVoiceClaims('org-a','session-a'),{claims:[],profileVersion:3});
  await assert.rejects(service.pendingVoiceClaims('org-b','session-a'),{status:404});
});

test('GET pending-claims returns the recoverable response for the manager org', async () => {
  db.prepare('UPDATE onboarding_sessions SET current_profile_version=2 WHERE org_id=? AND id=?').run('org-a','session-a');
  const controller = createOnboardingV2Controller({
    repositories:{foundation:repository},
    HttpError:class extends Error { constructor(status,message,code) { super(message); this.status=status; this.code=code; } },
    requireRole:context => { if (context?.role!=='manager') throw Object.assign(new Error('forbidden'),{status:403}); },
    transaction:callback => callback(),
    id:()=>'unused',
    now:()=>'2026-01-01T00:00:00.000Z',
    sendJson:(response,status,payload) => { response.statusCode=status; response.body=payload; },
    env:{CREWOS_ORG_ENGINE_V2:'true',CREWOS_ORG_ENGINE_V2_ORGS:'org-a'},
  });
  const response={};
  const handled=await controller.handle({
    path:'/api/onboarding/v2/sessions/session-a/pending-claims',method:'GET',response,
    body:{},context:{role:'manager'},org:{id:'org-a'},
  });
  assert.equal(handled,true);
  assert.equal(response.statusCode,200);
  assert.deepEqual(response.body,{claims:[{id:'pending',fieldPath:'business.description',value:'Current proposal',confirmed:false}],profileVersion:2});
  await assert.rejects(controller.handle({
    path:'/api/onboarding/v2/sessions/session-a/pending-claims',method:'GET',response:{},
    body:{},context:{role:'manager'},org:{id:'org-b'},
  }),{status:404});
});
