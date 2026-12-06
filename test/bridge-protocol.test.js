const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const protocol = import('data:text/javascript;base64,' + fs.readFileSync(require('node:path').join(__dirname, '../ui/js/bridge-protocol.js')).toString('base64'));
function deps() {
  const calls = [];
  return {calls, getMeta: async () => ({id: 'tt123', videos: [{id: 'tt123:2:3'}]}),
    getLibraryEntry: () => null, closePlayer: () => calls.push('close'), closeModals: () => {},
    push: async (name, params) => { calls.push(params); return {}; },
    focusEpisode: (_, id) => calls.push(id), resumeFlow: async () => ({status: 'stream_selection'}),
    runPlayerCommand: cmd => {calls.push(cmd); return true;}};
}
test('valid movie and exact episode navigation; no autoplay', async () => {
  const {executeRequest} = await protocol;
  const d = deps();
  let result = await executeRequest({id:'one', command:'open',content_type:'movie',content_id:'tt123'},d);
  assert.equal(result.delivery,'detail');
  result = await executeRequest({id:'two',command:'open',content_type:'episode',content_id:{series_id:'tt123',video_id:'tt123:2:3'}},d);
  assert.equal(result.video_id,'tt123:2:3');
  assert.equal(d.calls.at(-1),'tt123:2:3');
});
test('missing episode or resume preserves existing player', async () => {
  const {executeRequest} = await protocol;
  for (const patch of [{content_type:'episode',content_id:{series_id:'tt123',video_id:'missing'}},
                      {content_type:'movie',content_id:'tt123',resume:true}]) {
    const d=deps();
    await assert.rejects(executeRequest({id:'one',command:'open',...patch},d));
    assert.deepEqual(d.calls,[]);
  }
});
test('resume uses stored progress and reports stream selection, not playing', async () => {
  const {executeRequest} = await protocol;const d=deps();d.getLibraryEntry=()=>({time:42});
  assert.equal((await executeRequest({id:'one',command:'open',content_type:'movie',content_id:'tt123',resume:true},d)).delivery,'stream_selection');
});
test('unsafe IDs, extra fields and malformed seeks are rejected', async () => {
  const {validateRequest}=await protocol;
  for (const r of [{command:'open',content_type:'movie',content_id:'https://example.com'},
    {command:'open',content_type:'movie',content_id:'tt123\n'},
    {command:'open',content_type:'movie',content_id:'tt123',resume:'yes'},
    {command:'seek',position:-1},{command:'seek',position:NaN},{command:'seek',position:true},
    {command:'play',javascript:'alert(1)'},{command:'open',content_type:'episode',content_id:{series_id:'tt123',video_id:'tt123:1:2',extra:true}}])
    assert.throws(()=>validateRequest({id:'one',...r}));
});
test('playback requests use existing handler and fail if no player', async()=>{
  const {executeRequest}=await protocol;const d=deps();
  await executeRequest({id:'one',command:'seek',position:12},d);
  assert.deepEqual(d.calls,[{action:'seek_absolute',position:12}]);
  d.runPlayerCommand=()=>false;
  await assert.rejects(executeRequest({id:'two',command:'pause'},d),{code:'not_playing'});
});
test('episode numbers are structured only when the addon gives whole numbers', async () => {
  const {episodeFields} = await protocol;
  const meta = {videos: [
    {id: 'a:2:3', season: 2, episode: 3}, {id: 'a:1:7', season: 1, number: 7},
    {id: 'a:0:1', season: 0, episode: 1}, {id: 'a:s', season: '2', episode: '3'},
    {id: 'a:half', season: 1, episode: 1.5}, {id: 'a:neg', season: -1, episode: 2},
    {id: 'a:none', title: 'Special'}, {id: 'a:big', season: 1, episode: 100001},
  ]};
  assert.deepEqual(episodeFields(meta, 'a:2:3'), {season: 2, episode_number: 3});
  assert.deepEqual(episodeFields(meta, 'a:1:7'), {season: 1, episode_number: 7});
  assert.deepEqual(episodeFields(meta, 'a:0:1'), {season: 0, episode_number: 1});
  for (const id of ['a:s', 'a:half', 'a:neg', 'a:none', 'a:big', 'missing', null])
    assert.deepEqual(episodeFields(meta, id), {});
  assert.deepEqual(episodeFields({name: 'Film'}, null), {});
  assert.deepEqual(episodeFields(undefined, 'a:2:3'), {});
});

test('a cancelled slow lookup cannot navigate or stop the existing player', async () => {
  const {executeRequest}=await protocol;const d=deps();
  let cancelled=false;
  d.cancelled=()=>cancelled;
  d.getMeta=async()=>{cancelled=true;return {id:'tt123'};};
  await assert.rejects(executeRequest({id:'one',command:'open',content_type:'movie',content_id:'tt123'},d),{code:'command_timeout'});
  assert.deepEqual(d.calls,[]);
});
