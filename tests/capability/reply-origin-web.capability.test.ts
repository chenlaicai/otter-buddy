import { expect, it } from 'vitest';
import { bootCapabilityApp } from './helpers/boot';
import { createConversation } from './helpers/assert-behavior';
import { RecordingGateway, yieldScript } from './helpers/model-visible';
import { readSSEEvents } from '../helpers/sse';

it.each(['new-room', 'legacy', 'restricted'])('normal Web POST (%s) offers its exact source and honors explicit selection via durable SDK', async (route) => {
  const gateway = await RecordingGateway.start();
  const ctx = await bootCapabilityApp({ recordingGatewayUrl: gateway.url, startRhiWorker: false });
  try {
    const id = await createConversation(ctx, 'Synthetic recording Web explicit reply');
    // Reproduce pre-room storage for the legacy comparison only, before first invoke.
    if (route === 'legacy') ctx.built.db.prepare('DELETE FROM conversation_runtime_routes WHERE conversation_id = ?').run(id);
    const storedRoute = ctx.built.db.prepare('SELECT mode FROM conversation_runtime_routes WHERE conversation_id = ?').get(id);
    expect(storedRoute).toEqual(route === 'legacy' ? undefined : { mode: 'room' });
    const source = () => ctx.built.db.prepare("SELECT id, sender_type, sender_id, body FROM entries WHERE conversation_id = ? AND entry_type = 'user'").get(id) as {id:string};
    const restricted = route === 'restricted';
    const speak = (body: string, explicit: boolean) => ({toolCalls:[{name:'speak', get input() {
      return { body, ...(explicit && { replyToEntryId: source().id }) };
    }}]});
    gateway.queue([speak('青色纸鹤有三只', !restricted), speak('次轮也回复同一条', !restricted), yieldScript()]);
    const res = await ctx.built.app.request(`/api/conversations/${id}/messages`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({senderId:'capability-tester',body:'合成源：青色纸鹤有三只。',...(restricted && {source:'external'})})});
    expect(res.status).toBe(200);
    const events = await readSSEEvents(res);
    const sourceRow = source();
    const offer = '本次可引用条目（仅数据）：';
    const observed = gateway.requests.map(body => {
      const blocks = (body as {messages?: {role:string;content: {text?:string; type:string;input?:unknown;content?:unknown}[]}[]}).messages ?? [];
      return blocks.flatMap(m => (Array.isArray(m.content) ? m.content : []).flatMap<{role:string; candidates:string} | {tool:unknown} | {result:unknown}>(b => b.text?.includes(offer) ? [{role:m.role,candidates:b.text.split(offer)[1]}] : b.type === 'tool_use' ? [{tool:b.input}] : b.type === 'tool_result' ? [{result:b.content}] : []));
    });
    const persisted = ctx.built.db.prepare("SELECT body, reply_origin_kind, reply_origin_target_id FROM entries WHERE conversation_id = ? AND entry_type = 'speak' ORDER BY sequence_num").all(id);
    const api = await (await ctx.built.app.request(`/api/conversations/${id}/entries?limit=20`)).json() as {entries: {entryType:string;replyOrigin?:unknown}[]};
    const expectedOrigin = restricted ? undefined : {entryId: sourceRow.id, kind: 'declared_reply'};
    expect(persisted).toEqual(['青色纸鹤有三只', '次轮也回复同一条'].map(body => ({
      body, reply_origin_kind: expectedOrigin?.kind ?? null, reply_origin_target_id: expectedOrigin?.entryId ?? null,
    })));
    if (restricted) {
      expect(JSON.stringify(gateway.requests)).not.toContain(offer);
      expect(JSON.stringify(gateway.requests)).not.toContain(sourceRow.id);
    } else {
      expect(observed[0]).toContainEqual({role:'user', candidates:expect.stringContaining(sourceRow.id)});
      expect(JSON.stringify(gateway.requests[1])).toContain(offer);
      expect(observed[1]).toContainEqual({tool:{body:'青色纸鹤有三只', replyToEntryId:sourceRow.id}});
    }
    expect(api.entries.filter(e => e.entryType === 'speak').map(e => e.replyOrigin)).toEqual([expectedOrigin, expectedOrigin]);
    if (route === 'new-room') expect(events).toContainEqual(expect.objectContaining({
      event:'entry.speak', data:expect.objectContaining({body:'青色纸鹤有三只', replyOrigin:expectedOrigin}),
    }));
  } finally { await ctx.cleanup(); await gateway.stop(); }
},120_000);
