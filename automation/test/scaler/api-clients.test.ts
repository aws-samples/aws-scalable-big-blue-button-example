// The checksum builders and the answer parsers of the two APIs the scaler talks to (src/bbb.ts, src/scalelite.ts).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { apiChecksum, bbbUrl, chatCall, hostCalls, hostObservation, parseChatSent, parseDeleted, parseMeetings, parseProcessingRecordings, parseRecordingList, recordKey } from '../../src/bbb.ts';
import { addServerRequest, deleteRecordingRequest, getRecordingsRequest, getServersRequest, parseServer, parseServers, RECORD_ID_PREFIX_MAX, sameServerUrl, subPrefixes, updateServerRequest } from '../../src/scalelite.ts';

test('BigBlueButton checksum: the known vector of the API documentation', () => {
  // https://docs.bigbluebutton.org/development/api/ , "API Security Model" / "Usage" (fetched 2026-11-12): call create,
  // the query below and the secret 639259d4-9dd8-4b25-bf01-95f9567eaf4b give the SHA-1 1fcbb0c4fc1f039f73aa6d697d2db9ba7f803f17.
  const query = 'name=Test+Meeting&meetingID=abc123&attendeePW=111222&moderatorPW=333444';
  assert.equal(apiChecksum('create', query, '639259d4-9dd8-4b25-bf01-95f9567eaf4b', 'sha1'), '1fcbb0c4fc1f039f73aa6d697d2db9ba7f803f17');
  // The same input with SHA-256, the scaler's default (supportedChecksumAlgorithms includes it by default).
  assert.equal(apiChecksum('create', query, '639259d4-9dd8-4b25-bf01-95f9567eaf4b'), createHash('sha256').update(`create${query}639259d4-9dd8-4b25-bf01-95f9567eaf4b`).digest('hex'));
});

test('BigBlueButton URLs: the checksum covers exactly the query string sent, encoded', () => {
  const base = 'https://g1-1.bbb.conference.example.com/bigbluebutton/api/';
  assert.equal(bbbUrl(base, 'getMeetings', 's'), `https://g1-1.bbb.conference.example.com/bigbluebutton/api/getMeetings?checksum=${apiChecksum('getMeetings', '', 's')}`);
  const { recordings } = hostCalls(base, 's');
  assert.equal(recordings, `https://g1-1.bbb.conference.example.com/bigbluebutton/api/getRecordings?state=processing%2Cprocessed&checksum=${apiChecksum('getRecordings', 'state=processing%2Cprocessed', 's')}`);
});

test('Scalelite checksum: call name + query + LOADBALANCER_SECRET, the BigBlueButton formula (api_helper.rb verify_checksum, v1.8.7)', () => {
  // Scalelite's documentation gives no vector; its controller checks the same formula as BigBlueButton, so the
  // documented BigBlueButton vector holds for it too.
  assert.equal(apiChecksum('create', 'name=Test+Meeting&meetingID=abc123&attendeePW=111222&moderatorPW=333444', '639259d4-9dd8-4b25-bf01-95f9567eaf4b', 'sha1'), '1fcbb0c4fc1f039f73aa6d697d2db9ba7f803f17');
  const base = 'https://scalelite.conference.example.com';
  assert.deepEqual(getServersRequest(base, 'k'), { method: 'GET', url: `${base}/scalelite/api/getServers?checksum=${apiChecksum('getServers', '', 'k')}` });
  // POST: the body is JSON and not covered by the checksum; the query is empty.
  const add = addServerRequest(base, 'k', 'https://g1-1.bbb.conference.example.com/bigbluebutton/api', 'bbb-secret');
  assert.equal(add.url, `${base}/scalelite/api/addServer?checksum=${apiChecksum('addServer', '', 'k')}`);
  assert.deepEqual(JSON.parse(add.body!), { server: { url: 'https://g1-1.bbb.conference.example.com/bigbluebutton/api', secret: 'bbb-secret' } });
  for (const [state, verb] of [['enabled', 'enable'], ['cordoned', 'cordon'], ['disabled', 'disable']] as const) {
    const r = updateServerRequest(base, 'k', 'srv-1', state);
    assert.equal(r.method, 'POST');
    assert.deepEqual(JSON.parse(r.body!), { id: 'srv-1', server: { state: verb } });
  }
});

const meetingsXml = (inner: string) => `<?xml version="1.0"?><response><returncode>SUCCESS</returncode><meetings>${inner}</meetings></response>`;

test('getMeetings: each meeting with its internal id, start, participants and videos; metadata cannot shadow a field', () => {
  const xml = meetingsXml(`
    <meeting><metadata><internalMeetingID>forged</internalMeetingID><participantCount>0</participantCount><startTime>1</startTime></metadata>
      <meetingName>A &amp; B &#60;&#x3e; &unknown;</meetingName><meetingID>room-1</meetingID><internalMeetingID>183f0bf3&#45;1531241258036</internalMeetingID>
      <createTime>1531241258036</createTime><startTime>1531241258074</startTime><participantCount>12</participantCount><videoCount>3</videoCount>
      <metadata><internalMeetingID>forged</internalMeetingID><participantCount>0</participantCount></metadata><attendees><attendee><userID>u</userID></attendee></attendees>
      <isBreakout>false</isBreakout><breakoutRooms><breakout>9f-1531241258999</breakout></breakoutRooms></meeting>
    <meeting><internalMeetingID>9f&#x2d;1531241258999&unknown;</internalMeetingID><createTime>1531241258999</createTime><startTime>0</startTime>
      <participantCount>0</participantCount><videoCount>0</videoCount><isBreakout>true</isBreakout><metadata/></meeting>`);
  assert.deepEqual(parseMeetings(xml), [
    { id: '183f0bf3-1531241258036', meetingId: 'room-1', startedAt: 1531241258074, participants: 12, videos: 3 },
    { id: '9f-1531241258999&unknown;', startedAt: 1531241258999, participants: 0, videos: 0 },
  ]);
  assert.deepEqual(parseMeetings('<response><returncode>SUCCESS</returncode><meetings/><messageKey>noMeetings</messageKey></response>'), []);
});

// Landing S1-06d, owner-order: 2026-11-24 (S1 plan). Only a recordable meeting carries a record key; metadata cannot fake one.
test('getMeetings: a meeting created recordable carries the 8-character key of its record id, others none', () => {
  const m = (id: string, recording: string) => `<meeting><metadata><recording>true</recording></metadata><internalMeetingID>${id}</internalMeetingID><createTime>1</createTime><participantCount>1</participantCount><videoCount>0</videoCount>${recording}</meeting>`;
  const [a, b, c] = parseMeetings(meetingsXml(m('aa-1', '<recording>true</recording>') + m('bb-2', '<recording>false</recording>') + m('cc-3', '')));
  assert.equal(a.recordKey, recordKey('aa-1'));
  assert.match(a.recordKey!, /^[0-9a-f]{8}$/);
  assert.equal(recordKey('aa-1'), createHash('sha256').update('aa-1').digest('hex').slice(0, 8));
  assert.equal(b.recordKey, undefined);
  assert.equal(c.recordKey, undefined);
});

// M02, owner-order: 2026-11-18 (O-11).
test('sendChatMessage: a signed URL with meetingID and message; SUCCESS is sent, meetingNotFound is a meeting that ended, anything else throws', () => {
  const url = new URL(chatCall('https://g1-1.bbb.example.com/bigbluebutton/api', 's3cret', 'room 1', 'Ä & b'));
  assert.equal(url.pathname, '/bigbluebutton/api/sendChatMessage');
  assert.deepEqual([...url.searchParams.keys()], ['meetingID', 'message', 'checksum']);
  assert.deepEqual([url.searchParams.get('meetingID'), url.searchParams.get('message')], ['room 1', 'Ä & b']);
  assert.equal(url.searchParams.get('checksum'), apiChecksum('sendChatMessage', 'meetingID=room%201&message=%C3%84%20%26%20b', 's3cret'));
  assert.equal(parseChatSent('<response><returncode>SUCCESS</returncode><messageKey></messageKey><message></message></response>'), 'sent');
  assert.equal(parseChatSent('<response><returncode>FAILED</returncode><messageKey>meetingNotFound</messageKey></response>'), 'ended');
  assert.throws(() => parseChatSent('<response><returncode>FAILED</returncode><messageKey>sizeError</messageKey></response>'), /sendChatMessage: returncode FAILED \(sizeError\)/);
  assert.throws(() => parseChatSent('<html>503</html>'), /not a BigBlueButton API response/);
});

test('getMeetings: a failed or malformed answer throws (the host is then unknown, never empty)', () => {
  assert.throws(() => parseMeetings('<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>'), /returncode FAILED \(checksumError\)/);
  assert.throws(() => parseMeetings('<html>503</html>'), /not a BigBlueButton API response/);
  assert.throws(() => parseMeetings(meetingsXml('<meeting><createTime>1</createTime><participantCount>1</participantCount><videoCount>0</videoCount></meeting>')), /without internalMeetingID/);
  assert.throws(() => parseMeetings(meetingsXml('<meeting><internalMeetingID>x</internalMeetingID><createTime>1</createTime><participantCount>many</participantCount><videoCount>0</videoCount></meeting>')), /participantCount is not a count/);
  assert.throws(() => parseMeetings(meetingsXml('<meeting><internalMeetingID>x</internalMeetingID><participantCount>1</participantCount><videoCount>0</videoCount></meeting>')), /no start or create time/);
  assert.equal(hostObservation(undefined, '<response/>'), undefined);
});

test('getRecordings: counts processing and processed recordings; a state in metadata or playback does not count', () => {
  const xml = `<response><returncode>SUCCESS</returncode><recordings>
    <recording><recordID>a</recordID><state>processing</state><metadata><state>published</state></metadata></recording>
    <recording><recordID>b</recordID><state>processed</state></recording>
    <recording><recordID>c</recordID><metadata><state>processing</state></metadata><playback><format><state>processing</state></format></playback><state>published</state></recording>
  </recordings></response>`;
  assert.equal(parseProcessingRecordings(xml), 2);
  assert.equal(parseProcessingRecordings('<response><returncode>SUCCESS</returncode><recordings></recordings><messageKey>noRecordings</messageKey></response>'), 0);
  assert.throws(() => parseProcessingRecordings('<response><returncode>FAILED</returncode></response>'), /FAILED/);
});

test('getServers: the list without secrets; 404 "No servers are configured" is an empty list; anything else throws', () => {
  const list = [{ id: 'srv-1', url: 'https://g1-1.bbb.x/bigbluebutton/api', secret: 'sss', tag: '', state: 'cordoned', load: '17', load_multiplier: '1.0', online: 'online' },
    { id: 'srv-2', url: 'https://g1-2.bbb.x/bigbluebutton/api', secret: 'sss', tag: '', state: 'disabled', load: 'unavailable', load_multiplier: '1.0', online: 'offline' }];
  const servers = parseServers(200, JSON.stringify(list));
  assert.deepEqual(servers, [
    { id: 'srv-1', url: 'https://g1-1.bbb.x/bigbluebutton/api', state: 'cordoned', online: true, load: 17 },
    { id: 'srv-2', url: 'https://g1-2.bbb.x/bigbluebutton/api', state: 'disabled', online: false, load: 0 },
  ]);
  assert.ok(!JSON.stringify(servers).includes('sss'));
  assert.deepEqual(parseServers(404, JSON.stringify({ error: 'No servers are configured' })), []);
  assert.throws(() => parseServers(404, '{"error":"Not Found"}'), /HTTP 404/);
  assert.throws(() => parseServers(503, 'Service Unavailable'), /HTTP 503/);
  assert.throws(() => parseServers(200, '<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>'), /XML error/);
  assert.throws(() => parseServers(200, '{"id":"x"}'), /not a list/);
  assert.throws(() => parseServers(200, JSON.stringify([{ ...list[0], state: 'panic' }])), /state "panic"/);
  assert.throws(() => parseServers(200, JSON.stringify([{ ...list[0], online: true }])), /online true/);
  assert.throws(() => parseServers(200, 'not json'), /not JSON/);
  assert.deepEqual(parseServer('addServer', 201, JSON.stringify(list[1])).id, 'srv-2');
  assert.throws(() => parseServer('updateServer', 400, '{"error":"Invalid state parameter"}'), /HTTP 400/);
});

test('server URLs compare without trailing slashes and case of the host', () => {
  assert.ok(sameServerUrl('https://G1-1.bbb.example.com/bigbluebutton/api/', 'https://g1-1.bbb.example.com/bigbluebutton/api'));
  assert.ok(!sameServerUrl('https://g1-1.bbb.example.com/bigbluebutton/api', 'https://g1-10.bbb.example.com/bigbluebutton/api'));
  assert.ok(!sameServerUrl('http://g1-1.bbb.example.com/bigbluebutton/api', 'https://g1-1.bbb.example.com/bigbluebutton/api'));
});

// Scalelite's recording calls for the retention run.
// owner-order: 2026-11-10 (recording retention as a scaler mode)
test('Scalelite recording calls: GET under /bigbluebutton/api, the checksum over call name and the query sent', () => {
  const id = `${'0'.repeat(40)}-1700000000000`;
  const del = deleteRecordingRequest('https://scalelite.conference.example.com/', 's', id);
  assert.deepEqual(del, { method: 'GET', url: `https://scalelite.conference.example.com/bigbluebutton/api/deleteRecordings?recordID=${id}&checksum=${apiChecksum('deleteRecordings', `recordID=${id}`, 's')}` });
  const list = getRecordingsRequest('https://scalelite.conference.example.com', 's', 'c');
  const query = 'recordID=c&state=published%2Cunpublished';
  assert.deepEqual(list, { method: 'GET', url: `https://scalelite.conference.example.com/bigbluebutton/api/getRecordings?${query}&checksum=${createHash('sha256').update(`getRecordings${query}s`).digest('hex')}` });
  assert.equal('body' in list || 'body' in del, false);
  // The 16 sub-prefixes of a slice, none below the 40 hex digits of one meeting.
  assert.deepEqual(subPrefixes('c'), [...'0123456789abcdef'].map((d) => `c${d}`));
  assert.equal(subPrefixes('9'.repeat(39)).at(-1), `${'9'.repeat(39)}f`);
  assert.deepEqual(subPrefixes('9'.repeat(RECORD_ID_PREFIX_MAX)), []);
});

test('getRecordings answer: ID, state, published, end time; metadata and playback never shadow a field; a broken answer throws', () => {
  const xml = '<response><returncode>SUCCESS</returncode><recordings>'
    // Metadata first: a user-set field named like a real one must not shadow it, wherever it stands.
    + '<recording><metadata><state>published</state><published>true</published><endTime>5</endTime><recordID>forged</recordID></metadata>'
    + '<playback><format><type>presentation</type><url>https://x/playback/presentation/2.3/r1</url><length>3</length><state>published</state></format></playback>'
    + '<recordID>r1</recordID><name>Room &lt;1&gt;</name><published>false</published><state>unpublished</state><startTime>1</startTime><endTime>1700000000000</endTime>'
    + '<playback><format><type>presentation</type><url>https://x/playback/presentation/2.3/r1</url><length>3</length></format></playback></recording>'
    + '<recording><recordID>r2</recordID><published>true</published><state>published</state><endTime>0</endTime><metadata/></recording>'
    + '<recording><recordID>r3</recordID><published>true</published></recording></recordings></response>';
  assert.deepEqual(parseRecordingList(xml), [
    { id: 'r1', state: 'unpublished', published: false, endTime: 1700000000000 },
    { id: 'r2', state: 'published', published: true, endTime: 0 },
    { id: 'r3', state: '', published: true, endTime: undefined },
  ]);
  assert.deepEqual(parseRecordingList('<response><returncode>SUCCESS</returncode><recordings></recordings><messageKey>noRecordings</messageKey></response>'), []);
  assert.throws(() => parseRecordingList('<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>'), /returncode FAILED \(checksumError\)/);
  assert.throws(() => parseRecordingList('<html>502</html>'), /not a BigBlueButton API response/);
  assert.throws(() => parseRecordingList('<response><returncode>SUCCESS</returncode><recordings><recording><state>published</state></recording></recordings></response>'), /without recordID/);
});

test('deleteRecordings answer: deleted, gone already (notFound), else an error', () => {
  assert.equal(parseDeleted('<response><returncode>SUCCESS</returncode><deleted>true</deleted></response>'), 'deleted');
  assert.equal(parseDeleted('<response><returncode>FAILED</returncode><messageKey>notFound</messageKey><message>We could not find recordings</message></response>'), 'gone');
  assert.throws(() => parseDeleted('<response><returncode>FAILED</returncode><messageKey>checksumError</messageKey></response>'), /returncode FAILED \(checksumError\)/);
  assert.throws(() => parseDeleted('<response><returncode>FAILED</returncode><messageKey>internalError</messageKey></response>'), /internalError/);
  assert.throws(() => parseDeleted('<response><returncode>SUCCESS</returncode></response>'), /SUCCESS without deleted true/);
  assert.throws(() => parseDeleted('Bad Gateway'), /not a BigBlueButton API response/);
});
