import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {once} from 'node:events';
import os from 'node:os';
import path from 'node:path';
import {fillProtectedPassword,passwordPage,passwordFile,protectedField,readPassword} from '../mcp/protected-password.mjs';
import {BrowserLane} from '../mcp/browser.mjs';
import {normalizeSettings,enabledToolsForSettings,browserRoutingInstructions} from '../mcp/settings.mjs';
import {assertOperation,classifyOperation,collectApprovalRequirements,consumeGrant,installHostPolicy,mintGrant} from '../mcp/policy.mjs';
import {McpTestClient} from './mcp-test-client.mjs';

const secret='synthetic-only-ДШ!';
const name='windows_computer_use_fill_saved_password';
const args={browserTab:'test1',elementId:'test1:4',pageUrl:'https://example.test/one/',credentialFile:'C:\\local\\fixture.xml'};
const submitArgs={...args,submitElementId:'test1:5'};
const config=normalizeSettings({browserProtectedPassword:true,browserSignIn:true});
const env={passwordSettings:config};

// Настройка состоит из переключателя; аргументы формы проверяются отдельно.
test('контекстные параметры без сохранения адреса и пути',()=>{
  assert.equal(normalizeSettings({}).browserProtectedPassword,false);
  assert.ok(!enabledToolsForSettings({}).includes('fill_saved_password'));
  assert.ok(enabledToolsForSettings(config).includes('fill_saved_password'));
  assert.ok(enabledToolsForSettings({...config,browserSignIn:false}).includes('fill_saved_password'));
  for(const settings of [{browserVisible:false},{browserApp:'firefox'},{browserProtectedPassword:false}]) {
    assert.ok(!enabledToolsForSettings({...config,...settings}).includes('fill_saved_password'));
  }
  const instructions=browserRoutingInstructions(config,undefined,true);
  assert.match(instructions,/browser_element_info reports passwordPresent/);
  assert.match(instructions,/one exact page and file pair per chat/);
  assert.doesNotMatch(instructions,/never type passwords or codes yourself/);
  assert.deepEqual(normalizeSettings({...config,browserPasswordPage:'old',browserPasswordFile:'old'}),config);
  for(const url of ['http://example.test/one/','https://a@b.test/','https://example.test/?','https://example.test/#','https://example.test/\u202e/']) assert.equal(passwordPage(url),null);
  for(const file of ['test.xml','\\\\server\\share\\test.xml','C:\\dir\\..\\test.xml','C:\\test.xml:stream','C:\\dir\\test.txt','C:\\dir\\x\u202e.xml']) assert.equal(passwordFile(file),null);
  assert.equal(classifyOperation(name,args).kind,'deny');
  assert.equal(classifyOperation(name,args,env).kind,'ask');
  assert.equal(classifyOperation(name,submitArgs,env).kind,'ask');
  for(const submitElementId of ['tother:5',args.elementId,'test1:address',null]) {
    assert.equal(classifyOperation(name,{...args,submitElementId},env).kind,'deny');
  }
  assert.equal(classifyOperation(name,{...args,elementId:'tother:1'},env).kind,'deny');
  assert.equal(classifyOperation(name,{...args,password:secret},env).kind,'deny');
  assert.throws(()=>assertOperation(name,args,{env,approved:true}),/PASSWORD_APPROVAL_REQUIRED/);
  const grants=collectApprovalRequirements(name,args);
  assert.doesNotThrow(()=>assertOperation(name,args,{env,grants}));
  assert.throws(()=>assertOperation(name,{...args,pageUrl:'https://example.test/other/'},{env,grants}),/PASSWORD_APPROVAL_REQUIRED/);
  assert.equal(classifyOperation('batch',{steps:[{action:'fill_saved_password',arguments:args}]},env).kind,'deny');
});

// Разрешение привязано к объекту чата и точной паре; MCP всё равно получает одноразовый токен.
test('первое подтверждение на чат, запрет переноса и отзыв при смене настроек',async()=>{
  const hooks={}, asks=[], tokens=[], seen=new Map(), key='fixture-key';
  const firstChat={}, secondChat={};
  const otherPage={...args,pageUrl:'https://example.test/two/'};
  const otherFile={...args,credentialFile:'C:\\local\\other.xml'};
  let policy='ask', choice='allowed-once', changeDuringApproval;
  const services={approval:{effectivePolicy:()=>policy,request:async req=>{
    asks.push(req);
    await changeDuringApproval?.();
    return choice;
  }}};
  const registered=installHostPolicy({on:(event,fn)=>hooks[event]=fn,get:key=>services[key]}, {getPasswordSettings:()=>config,approvalSecret:key});
  const dispatch=async(session,arguments_,signal)=>{
    const execution={name:'mcp__wincu__'+name,arguments:arguments_,agent:{session},signal};
    assert.equal((await hooks['tools/pre-execute'](execution,async()=>({kind:'allow'}))).kind,'allow');
    return hooks['tools/execute'](execution,async()=>{
      const token=execution.arguments._wcuApproval;
      assert.ok(consumeGrant(token,name,arguments_,key,seen));
      assert.equal(consumeGrant(token,name,arguments_,key,seen),false);
      tokens.push(token);
    });
  };
  await dispatch(firstChat,args);
  assert.ok(asks[0].displayReason.ru.includes(args.pageUrl));
  assert.ok(asks[0].displayReason.ru.includes(args.credentialFile));
  assert.match(asks[0].displayReason.ru,/на весь текущий чат.*отправку формы входа/);
  await dispatch(firstChat,{...args,browserTab:'test2',elementId:'test2:5',submitElementId:'test2:6'});
  assert.equal(asks.length,1);
  await assert.rejects(dispatch(firstChat,otherPage),/new chat/);
  await assert.rejects(dispatch(firstChat,otherFile),/new chat/);
  await dispatch(secondChat,otherFile);
  assert.equal(asks.length,2);
  assert.equal(new Set(tokens).size,3);
  policy='never';
  await assert.rejects(dispatch(firstChat,args),/interactive chat/);
  assert.equal(asks.length,2);
  policy='ask';
  registered.clearPasswordGrants();
  await assert.rejects(dispatch(firstChat,args),/new chat/);
  choice='rejected';
  const declinedChat={};
  await assert.rejects(dispatch(declinedChat,args),/not confirmed/);
  await assert.rejects(dispatch(declinedChat,args),/single confirmation/);
  choice='allowed-once';
  changeDuringApproval=registered.clearPasswordGrants;
  await assert.rejects(dispatch({},args),/settings changed/);
  const controller=new AbortController();
  changeDuringApproval=()=>controller.abort();
  await assert.rejects(dispatch({},args,controller.signal),/settings changed/);
  assert.equal(tokens.length,3);
  changeDuringApproval=undefined;
  await dispatch({},args);
  assert.equal(asks.length,6);

  const concurrentChat={};
  const pending=Promise.withResolvers();
  const requested=Promise.withResolvers();
  changeDuringApproval=()=>{requested.resolve();return pending.promise;};
  const first=dispatch(concurrentChat,args);
  try {
    await requested.promise;
    await assert.rejects(dispatch(concurrentChat,args),/single confirmation/);
    await assert.rejects(dispatch(concurrentChat,otherPage),/new chat/);
    assert.equal(asks.length,7);
  } finally {pending.resolve();await first;}
  await dispatch(concurrentChat,{...args,browserTab:'test3',elementId:'test3:6'});
  assert.equal(asks.length,7);
});

// Подменяет только границу CDP; operation и значения берутся из реальных аргументов вызова.
function mockLane(run) {
  return {frames:{frame:()=>({}),world:async()=>2},beginProtectedWrite:()=>true,
    send:async(_tab,method,params)=>{
      if(method==='DOM.resolveNode') return {object:{objectId:`fixture-${params.backendNodeId.backendNodeId}`}};
      assert.equal(method,'Runtime.callFunctionOn');
      return {result:{value:await run(params.arguments,params.objectId)}};
    }};
}

// Проверяет браузерную границу без сайта, пароля из профиля и действий на рабочем столе.
test('валидация цели, отмена и ошибки CDP без раскрытия значения',async()=>{
  const calls=[];
  const node={frameId:'root',backendNodeId:4};
  const tab={browser:{source:'agent',headless:false},mainFrameId:'root',document:'1',url:args.pageUrl};
  const lane=mockLane(parameters=>{const values=parameters.map(item=>item.value);calls.push(values);return values[1]==='probe'?'empty':'filled';});
  const request={};
  const input={lane,tab,node,args,request,getSettings:async()=>config,lookup:async()=>secret};
  assert.deepEqual(await fillProtectedPassword(input),{ok:true,code:'PASSWORD_FILLED',submitted:false});
  assert.deepEqual(calls,[[args.pageUrl,'probe',null],[args.pageUrl,'fill',secret]]);
  let reads=0;
  const refused={...input,lookup:async()=>{reads++;return secret;}};
  for(const changes of [{url:'https://example.test/two/'},{browser:{source:'user',headless:false}},{browser:{source:'agent',headless:true}}]) {
    assert.equal((await fillProtectedPassword({...refused,tab:{...tab,...changes}})).ok,false);
  }
  assert.equal((await fillProtectedPassword({...refused,node:{...node,frameId:'iframe'}})).ok,false);
  assert.equal(reads,0);
  const cancelled={};
  assert.equal((await fillProtectedPassword({...input,request:cancelled,lookup:async()=>{cancelled.cancelled=true;return secret;}})).ok,false);
  assert.equal(calls.filter(values=>values[1]==='fill').length,1);
  const throwing=mockLane(parameters=>{if(parameters[1].value==='fill')throw Error(secret);return 'empty';});
  const result=await fillProtectedPassword({...input,lane:throwing,request:{}});
  assert.equal(result.code,'PASSWORD_WRITE_UNCONFIRMED');
  assert.ok(!JSON.stringify(result).includes(secret));
});

// Проверяет браузерную проверку поля на синтетических значениях без доступа к профилю.
test('автозаполнение Chromium распознаётся даже при пустом DOM-значении',()=>{
  const page=new URL(args.pageUrl);
  class Input {
    current='';
    get value(){return this.current;}
    set value(value){this.current=value;}
    matches(selector){return selector===':-webkit-autofill' && this.autofill;}
    getClientRects(){return [1];}
  }
  const window={isSecureContext:true};window.top=window;
  const document={baseURI:page.href,querySelector:()=>null};
  class Form {
    attrs={method:'post',action:page.href};
    get elements(){return this.fields;}
    getAttribute(key){return this.attrs[key]??null;}
    requestSubmit(button){this.sent=button;}
  }
  class Button extends Input { attrs={}; getAttribute(key){return this.attrs[key]??null;} }
  const run=new Function('window','location','document','HTMLInputElement','getComputedStyle','HTMLButtonElement','HTMLFormElement',`return (${protectedField.toString()})`)(window,page,document,Input,()=>({visibility:'visible'}),Button,Form);
  const input=Object.assign(new Input(),{type:'password',ownerDocument:document,isConnected:true});
  const form=new Form(); form.fields=[input]; input.form=form;
  const button=Object.assign(new Button(),{type:'submit',form,ownerDocument:document,isConnected:true});
  assert.equal(run.call(input,args.pageUrl,'probe'),'empty');
  input.autofill=true;
  assert.equal(run.call(input,args.pageUrl,'probe'),'autofilled');
  assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'present');
  assert.equal(run.call(input,args.pageUrl,'autofill',null,button),'present');
  assert.equal(input.value,'');
  input.value='browser-filled';
  assert.equal(run.call(input,args.pageUrl,'autofill',null,button),'submit-requested');
  assert.equal(form.sent,button);
  delete form.sent;
  input.autofill=false;
  assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'present');
  assert.equal(input.value,'browser-filled');
  input.value='';
  for(const attrs of [{formaction:'https://other.test/'},{formmethod:'get'},{formtarget:'_blank'}]) {
    button.attrs=attrs;
    assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'submit-rejected');
  }
  button.attrs={}; button.form=new Form();
  assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'submit-rejected');
  button.form=form;
  form.fields.push(Object.assign(new Input(),{type:'text',autocomplete:'one-time-code'}));
  assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'submit-rejected');
  form.fields.pop();
  assert.equal(form.sent,undefined);
  assert.equal(input.value,'');
  assert.equal(run.call(input,args.pageUrl,'fill',secret,button),'submit-requested');
  assert.equal(form.sent,button);
});

test('заполненное поле не вызывает чтение DPAPI и снимает защиту при гонке с автозаполнением',async()=>{
  const tab={browser:{source:'agent',headless:false},mainFrameId:'root',document:'1',url:args.pageUrl};
  let reads=0, guarded=false;
  let state='present';
  const lane=mockLane(parameters=>parameters[1].value==='probe'?state:'present');
  lane.beginProtectedWrite=()=>guarded=true;
  lane.releaseProtectedWrite=()=>guarded=false;
  const input={lane,tab,node:{frameId:'root'},args,request:{},getSettings:async()=>config,lookup:async()=>{reads++;return secret;}};
  const expected={ok:true,code:'PASSWORD_ALREADY_PRESENT',submitted:false};
  assert.deepEqual(await fillProtectedPassword(input),expected);
  assert.equal(reads,0);
  assert.equal(guarded,false);
  state='empty';
  assert.deepEqual(await fillProtectedPassword(input),expected);
  assert.equal(reads,1);
  assert.equal(guarded,false);
  assert.equal(input.request.passwordWriteStarted,false);
});

test('защищённая отправка привязана к документу и не читает DPAPI при автозаполнении',async()=>{
  const tab={browser:{source:'agent',headless:false},mainFrameId:'root',document:'1',url:args.pageUrl};
  const node={frameId:'root',document:'1',sessionId:'session',backendNodeId:4};
  const submitNode={...node,backendNodeId:5};
  let state='autofilled',reads=0,attempts=0;
  const lane=mockLane((parameters,objectId)=>{
    const [page,operation,value,button]=parameters;
    assert.equal(objectId,'fixture-4');
    assert.equal(page.value,args.pageUrl);
    assert.equal(button.objectId,'fixture-5');
    if(operation.value==='probe') return state;
    attempts++;
    assert.equal(operation.value,state==='autofilled'?'autofill':'fill');
    assert.equal(value.value,state==='autofilled'?null:secret);
    return 'submit-requested';
  });
  const call={lane,tab,node,submitNode,args:submitArgs,request:{},getSettings:async()=>config,lookup:async()=>{reads++;return secret;}};
  const expected={ok:true,code:'PASSWORD_SUBMIT_REQUESTED',submissionRequested:true};
  assert.deepEqual(await fillProtectedPassword(call),expected);
  assert.equal(reads,0);
  state='empty';
  assert.deepEqual(await fillProtectedPassword({...call,submitNode:{...submitNode,document:'old'}}),{ok:false,code:'PASSWORD_SUBMIT_TARGET_REJECTED'});
  assert.equal(reads,0);
  assert.deepEqual(await fillProtectedPassword(call),expected);
  assert.equal(reads,1);
  assert.equal(attempts,2);
});

test('обрыв связи не снимает защиту, подтверждённое закрытие браузера снимает',()=>{
  const lane=Object.create(BrowserLane.prototype);
  const child={exitCode:null,signalCode:null};
  const tab={browser:{child,cdp:{closed:true}}};
  assert.equal(lane.protectedTabClosed(tab),false);
  child.exitCode=0;
  assert.equal(lane.protectedTabClosed(tab),true);
  assert.equal(lane.protectedTabClosed({browser:{},protectedPasswordClosed:true}),true);
});

// Использует настоящий Windows DPAPI только со специально созданной временной записью.
test('чтение синтетического DPAPI и отказ для произвольного XML',{skip:process.platform!=='win32'},async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'wcu-dpapi-test-'));
  try {
    const file=path.join(root,'credential.xml');
    const command=`[pscredential]::new('fixture',(ConvertTo-SecureString '${secret}' -AsPlainText -Force)) | Export-Clixml -LiteralPath '${file.replaceAll("'","''")}'`;
    const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='psmodulepath'));
    await promisify(execFile)('powershell.exe',['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{env:cleanEnv,timeout:10000}).catch(()=>{throw Error('Не удалось создать синтетическую DPAPI-запись');});
    assert.ok(await readPassword(file)===secret,'Защищённое значение совпало');
    await writeFile(file,'<!DOCTYPE xml [<!ENTITY x SYSTEM "file:///blocked">]><xml>&x;</xml>');
    await assert.rejects(readPassword(file),/could not be opened/);
  } finally { await rm(root,{recursive:true,force:true}); }
});

// Проверяет реальный MCP-контракт; браузер отключён, DPAPI недостижим.
test('MCP скрывает инструмент по умолчанию и требует подписанное подтверждение',async()=>{
  const root=await mkdtemp(path.join(os.tmpdir(),'wcu-password-mcp-'));
  try {
    for(const enabled of [false,true]) {
      const key='synthetic-test-signing-key';
      const client=new McpTestClient(process.execPath,[path.join(import.meta.dirname,'../mcp/server.mjs')],{env:{...process.env,
        WCU_TOOL_MODE:'full',WCU_BROWSER_LANE:'off',WCU_TEST_NO_TAKEOVER:'1',WCU_ENABLED_TOOLS:'["fill_saved_password","tools"]',
        WCU_SETTINGS_JSON:JSON.stringify(enabled?config:{}),WCU_APPROVAL_SECRET:key,WCU_APPROVAL_LEDGER:path.join(root,'ledger.json')}});
      const closed=once(client.child,'close');
      try {
        await client.init();
        const {tools}=await client.request('tools/list');
        assert.equal(tools.some(tool=>tool.name===name),enabled);
        const refused=await client.call(name,submitArgs);
        assert.match(JSON.stringify(refused),enabled?/PASSWORD_APPROVAL_REQUIRED/:/TOOL_DISABLED_IN_SETTINGS/);
        if(enabled){
          const schema=tools.find(tool=>tool.name===name).inputSchema;
          assert.equal(schema.properties.submitElementId.type,'string');
          assert.ok(!schema.required.includes('submitElementId'));
          const token=mintGrant(name,submitArgs,key);
          assert.match(JSON.stringify(await client.call(name,{...submitArgs,submitElementId:'test1:6',_wcuApproval:token})),/invalid, expired or already used approval grant/);
          const call={...submitArgs,_wcuApproval:token};
          assert.match(JSON.stringify(await client.call(name,call)),/BROWSER_LANE_UNAVAILABLE/);
          assert.match(JSON.stringify(await client.call(name,call)),/already used approval grant/);
          assert.match(JSON.stringify(await client.call(name,{...args,password:secret})),/INVALID_ARGUMENTS/);
        }
      } finally {client.close();await closed;}
    }
  } finally {await rm(root,{recursive:true,force:true});}
});
