// Проверяем точную вкладку и Win32 foreground на изолированном профиле, без мыши и клавиатуры.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BrowserLane } from '../mcp/browser.mjs';

// Читаем системный HWND и его заголовок, не опираясь на эмуляцию фокуса страницы.
function foreground(){
  const shell=process.env.WINDOWS_CU_POWERSHELL||'powershell.exe';
  const code=`$ErrorActionPreference='Stop'; Add-Type 'using System; using System.Text; using System.Runtime.InteropServices; public static class FocusProbe{[DllImport("user32.dll")]public static extern IntPtr GetForegroundWindow();[DllImport("user32.dll",CharSet=CharSet.Unicode)]public static extern int GetWindowText(IntPtr hwnd,StringBuilder text,int max);}'; $h=[FocusProbe]::GetForegroundWindow(); $t=New-Object Text.StringBuilder 512; [void][FocusProbe]::GetWindowText($h,$t,512); $h.ToInt64(); $t.ToString()`;
  const result=spawnSync(shell,['-NoProfile','-NonInteractive','-Command',code],{encoding:'utf8',timeout:6000,windowsHide:true});
  assert.ifError(result.error);assert.equal(result.status,0,result.stderr);
  return result.stdout.trim().split(/\r?\n/);
}

// Подключаем вкладку к существующему окну или создаём второе окно того же процесса.
async function create(lane,browser,title,{newWindow=false}={}){
  const cdp=browser.cdp;
  const {targetId}=await cdp.send('Target.createTarget',{url:'about:blank',background:true,...(newWindow?{newWindow:true}:{}),...(browser.contextId?{browserContextId:browser.contextId}:{})});
  const tab=lane.tabFor(browser,{targetId,title:'',url:'about:blank'});
  await lane.send(tab,'Runtime.evaluate',{expression:'document.title='+JSON.stringify(title)});
  return tab;
}

const checked=[];
for(const [app,relative] of [['chrome','Google/Chrome/Application/chrome.exe'],['edge','Microsoft/Edge/Application/msedge.exe']]){
  const paths=[process.env.ProgramFiles,process.env['ProgramFiles(x86)']].filter(Boolean).map(base=>path.join(base,relative));
  let executable;
  for(const candidate of paths)if(await stat(candidate).then(entry=>entry.isFile(),()=>false)){executable=candidate;break;}
  if(!executable)continue;
  const root=await mkdtemp(path.join(os.tmpdir(),'wcu-browser-focus-'));
  const lane=new BrowserLane({env:{...process.env,WCU_BROWSER_HEADLESS:'0',WCU_BROWSER_SIGNIN:'0',WCU_BROWSER_EXE:executable,WCU_BROWSER_PROFILE:root}});
  try{
    const main=await lane.openTab(undefined,'about:blank',{}), browser=main.browser, cdp=browser.cdp;
    await lane.send(main,'Runtime.evaluate',{expression:'document.title="WCU focus target"'});
    const neighbor=await create(lane,browser,'WCU focus neighbor');
    const other=await create(lane,browser,'WCU focus decoy',{newWindow:true});
    const window=tab=>cdp.send('Browser.getWindowForTarget',{targetId:tab.targetId});
    const direct=await window(main), decoy=await window(other);
    assert.notEqual(direct.windowId,decoy.windowId);
    assert.equal((await window(neighbor)).windowId,direct.windowId);
    assert.equal(await lane.showTabWindow(neighbor,()=>true),true);
    await cdp.send('Browser.setWindowBounds',{windowId:direct.windowId,bounds:{windowState:'minimized'}});
    assert.equal(await lane.showTabWindow(other,()=>true),true);
    const before=foreground();
    assert.match(before[1]??'',/WCU focus decoy/);
    let target;
    await lane.run('tree',{browserTab:main.key},{},tab=>{target=tab;});
    assert.doesNotMatch(foreground()[1]??'',/WCU focus target|WCU focus neighbor/,'A read must not focus the minimized browser window');
    assert.equal(target,main);
    assert.equal(await lane.showTabWindow(target,()=>false),false);
    assert.equal((await window(main)).bounds.windowState,'minimized','An obsolete turn cannot restore its window');
    assert.equal(await lane.showTabWindow(target,()=>true),true);
    const after=foreground();
    assert.notEqual(after[0],before[0]);
    assert.match(after[1]??'',/WCU focus target/,'The exact window and tab must be in front');
    assert.notEqual((await window(main)).bounds.windowState,'minimized');
    browser.headless=true;
    assert.equal(lane.canShowTabWindow(main),false);
    assert.equal(await lane.showTabWindow(main,()=>true),false);
    checked.push(app);
  }finally{
    const child=lane.agentChild;
    await lane.shutdown();
    if(child)for(let i=0;i<50&&child.exitCode===null;i++)await delay(100);
    const owned=path.dirname(root)===path.resolve(os.tmpdir())&&path.basename(root).startsWith('wcu-browser-focus-');
    if(owned)await rm(root,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
assert.ok(checked.length,'Install Chrome or Edge to run the visible browser test');
console.log(JSON.stringify({passed:true,browsers:checked}));
