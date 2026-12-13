import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { assignedServer, acpTurn } from '../assigned-mcp.js';
import { Turn } from '../stream.js';

function gateway() {
  return { name: 'paperclip-assigned', url: 'http://127.0.0.1:3100/mcp/gateways/abc',
    connectionId: 'assignment:test', token: randomUUID() };
}

test('only opt-in agents with an assigned host gateway can start ACP', () => {
  const server = gateway();
  const ctx = {config: {}, runtimeMcp: {getServers: () => [server]}};
  assert.equal(assignedServer(ctx), null);
  ctx.config.assignedMcp = true;
  assert.equal(assignedServer(ctx),server);
  for (const url of ['http://example.org/mcp/gateways/abc','http://localhost:1212/mcp/gateways/abc','http://localhost:3100/api/tools']) {
    assert.throws(() => assignedServer({...ctx,runtimeMcp:{getServers:()=>[{...server,url}]}}));
  }
  assert.throws(() => assignedServer({config:ctx.config}));
});

test('ACP pins model and session, refuses local permission prompts, and suppresses tokens and thinking', async () => {
  const messages=[],logs=[];
  const stdin={write:line=>messages.push(JSON.parse(line)),end:()=>messages.push({end:true})};
  const ctx={config:{assignedMcp:true},onLog:async (stream,line)=>logs.push(line)};
  const server={...gateway(), names:['example'], authorize:()=>null};
  const sessionId=randomUUID();
  const turn=new Turn(ctx,{id:'gemini-4-carbon-high',effort:'high'},{sessionId,totals:{inputTokens:10}});
  const flow=acpTurn({server,cwd:'/work',prompt:'test',turn});
  const accept=frame=>flow.accept(JSON.stringify(frame),stdin);
  flow.start(stdin);
  await accept({id:1,result:{protocolVersion:1,agentCapabilities:{mcpCapabilities:{http:true},sessionCapabilities:{resume:{}}}}});
  assert.equal(messages.at(-1).method,'session/resume');
  assert.equal(messages.at(-1).params.sessionId,sessionId);
  assert.equal(messages.at(-1).params.mcpServers[0].headers[0].value,'Bearer '+server.token);
  await accept({id:2,result:{sessionId}});
  await accept({id:3,result:{}});
  await accept({id:4,result:{configOptions:[{id:'model',currentValue:'gemini-4-carbon'},{id:'thought_level',currentValue:'high'}]}});
  assert.equal(messages.at(-1).method,'session/prompt');
  assert(!JSON.stringify(messages.at(-1)).includes(server.token));
  await accept({method:'session/request_permission',id:21,params:{sessionId}});
  assert.equal(messages.at(-1).result.outcome.outcome,'cancelled');
  for(const [kind,value] of [['agent_thought_chunk','secret reasoning'],['agent_message_chunk','OK '+server.token]]) {
    await accept({method:'session/update',params:{sessionId,update:{sessionUpdate:kind,content:{type:'text',text:value}}}});
  }
  await accept({id:5,result:{stopReason:'end_turn',usage:{inputTokens:20,outputTokens:3}}});
  const result=await turn.finish({exitCode:0,signal:null,timedOut:false},'scope','/work');
  assert.equal(result.summary,'OK [redacted]');
  assert.equal(result.usage.inputTokens,20);
  assert.equal(messages.at(-1).end,true);
  assert(!JSON.stringify([result,logs]).includes(server.token));
  assert(!JSON.stringify([result,logs]).includes('secret reasoning'));
});
