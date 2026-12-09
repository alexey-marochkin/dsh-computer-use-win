import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const exec = promisify(execFile);

// Проверяет явный HTTPS-адрес для показа в запросе и сверки с текущим документом.
export function passwordPage(value) {
  if (typeof value !== 'string' || value.length > 1024 || /[\s?#\\\p{Cc}\p{Cf}]/u.test(value) || !value.startsWith('https://')) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname && !url.username && !url.password ? url.href : null;
  } catch { return null; }
}

// Разрешает только локальный абсолютный XML-путь; PS перепроверяет диск и переходы по ссылкам.
export function passwordFile(value) {
  if (typeof value !== 'string' || value.length > 1024 || !/^[a-z]:\\[^\r\n]+\.xml$/i.test(value) || /[<>:"|?*\/\p{Cc}\p{Cf}]/u.test(value.slice(2))) return null;
  if (value.slice(3).split('\\').some(part => !part || /[. ]$/u.test(part))) return null;
  return value;
}

// Проверяет пару из запроса; хост отдельно подтверждает её для текущего чата.
export function passwordTarget(args, settings) {
  const page = passwordPage(args?.pageUrl), file = passwordFile(args?.credentialFile);
  return settings?.browserProtectedPassword === true && settings.browserApp !== 'firefox' && settings.browserVisible !== false && page && file
    ? {page, file} : null;
}

// Запускает штатное расшифрование DPAPI; значение остаётся в локальном IPC и памяти.
export async function readPassword(credentialFile) {
  if (process.platform !== 'win32') throw Error('Windows is required');
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const helper = fileURLToPath(new URL('../scripts/read-protected-password.ps1', import.meta.url));
  const env = Object.fromEntries(Object.entries(process.env).filter(([key])=>key.toLowerCase()!=='psmodulepath'));
  const options = {env, windowsHide:true, timeout:5000, maxBuffer:4096, encoding:'utf8'};
  try {
    const {stdout} = await exec(shell, ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',helper,credentialFile], options);
    return stdout;
  } catch { throw Error('Protected file could not be opened'); }
}

// В изолированном мире проверяет документ, поле и необязательную кнопку той же формы.
// operation: probe — проверка, fill — подстановка, autofill — отправка с автозаполненным паролем.
export function protectedField(page, operation, secret, submitter) {
  if (window !== window.top || !window.isSecureContext || location.href !== page ||
    !(this instanceof HTMLInputElement) || this.ownerDocument !== document || !this.isConnected ||
    this.type !== 'password' || this.disabled || this.readOnly || this.matches(':disabled') ||
    /(?:^|\s)(?:new-password|one-time-code)(?:\s|$)/i.test(this.autocomplete) ||
    !this.getClientRects().length || getComputedStyle(this).visibility !== 'visible') return 'rejected';
  const form=this.form;
  if (submitter && (!(submitter instanceof HTMLButtonElement || submitter instanceof HTMLInputElement) ||
    submitter.ownerDocument!==document || !submitter.isConnected || submitter.type!=='submit' ||
    !form || submitter.form!==form || submitter.matches(':disabled') || !submitter.getClientRects().length ||
    getComputedStyle(submitter).visibility!=='visible')) return 'submit-rejected';
  if (form) {
    const effective=(name)=>submitter?.getAttribute('form'+name) ?? form.getAttribute(name);
    const action=new URL(effective('action') || location.href, document.baseURI);
    const target=effective('target') || document.querySelector('base[target]')?.getAttribute('target') || '';
    if (effective('method')?.toLowerCase()!=='post' || action.origin!==location.origin || action.username || action.password ||
      (submitter && target!=='' && target.toLowerCase()!=='_self')) return submitter?'submit-rejected':'rejected';
    if (submitter && Array.from(Object.getOwnPropertyDescriptor(HTMLFormElement.prototype,'elements').get.call(form)).some(input=>
      input instanceof HTMLInputElement && input!==this && (input.type==='password' || /(?:^|\s)one-time-code(?:\s|$)/i.test(input.autocomplete)))) return 'submit-rejected';
  }
  const {set,get}=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');
  // Автозаполнение Chromium может скрывать DOM-значение до жеста пользователя.
  const autofilled=this.matches(':-webkit-autofill');
  const populated=get.call(this)!=='' || autofilled;
  if (operation==='probe') return autofilled?'autofilled':populated?'present':'empty';
  if (operation==='autofill') {
    if (!submitter || !autofilled || get.call(this)==='') return 'present';
  } else {
    if (populated) return 'present';
    set.call(this,secret);
    if (get.call(this)!==secret) return 'rejected';
  }
  if (!submitter) return 'filled';
  HTMLFormElement.prototype.requestSubmit.call(form,submitter);
  return 'submit-requested';
}

// До чтения файла проверяет доверенный профиль, HTTPS-страницу, документ и пустое поле.
export async function fillProtectedPassword({lane,tab,node,submitNode,args,request,getSettings,lookup=readPassword}) {
  let writeStarted=false;
  try {
    const target=passwordTarget(args,await getSettings());
    const document=tab.document;
    const current=()=>!request?.cancelled&&!request?.signal?.aborted&&!tab.closed&&!tab.dialog&&tab.document===document;
    if (!target || !current() || tab.browser.source!=='agent' || tab.browser.headless!==false ||
      !node?.frameId || node.frameId!==tab.mainFrameId || tab.url!==target.page) return {ok:false,code:'PASSWORD_TARGET_REJECTED'};
    if (args.submitElementId && (!submitNode || submitNode.frameId!==node.frameId ||
      submitNode.document!==node.document || submitNode.sessionId!==node.sessionId)) return {ok:false,code:'PASSWORD_SUBMIT_TARGET_REJECTED'};
    const frame=lane.frames.frame(tab,node);
    const executionContextId=await lane.frames.world(tab,frame);
    const resolve=async (backendNodeId)=>(await lane.send(tab,'DOM.resolveNode',{backendNodeId,executionContextId})).object.objectId;
    const objectId=await resolve(node);
    const submitter=args.submitElementId ? await resolve(submitNode) : null;
    // Передаёт только статусы проверки обратно из браузера, не значения полей.
    const run=async (operation,secret=null)=>{
      const parameters=[{value:target.page},{value:operation},{value:secret}];
      if (submitter) parameters.push({objectId:submitter});
      const {result,exceptionDetails}=await lane.send(tab,'Runtime.callFunctionOn',{
        objectId,functionDeclaration:protectedField.toString(),arguments:parameters,returnByValue:true
      });
      if (exceptionDetails) throw Error('Protected browser action failed');
      return result?.value;
    };
    if (!current()) return {ok:false,code:'PASSWORD_TARGET_REJECTED'};
    const state=await run('probe');
    if (!current()) return {ok:false,code:'PASSWORD_FIELD_REJECTED'};
    if (state==='submit-rejected') return {ok:false,code:'PASSWORD_SUBMIT_TARGET_REJECTED'};
    if (state!=='empty' && state!=='present' && state!=='autofilled') return {ok:false,code:'PASSWORD_FIELD_REJECTED'};
    if (state==='present' || state==='autofilled' && !submitter) return {ok:true,code:'PASSWORD_ALREADY_PRESENT',submitted:false};
    const secret=state==='empty' ? await lookup(target.file) : null;
    if (state==='empty' && (typeof secret!=='string' || !secret.length || secret.length>512 || /[\x00-\x1f\x7f]/u.test(secret))) return {ok:false,code:'PASSWORD_FILE_REJECTED'};
    const latest=passwordTarget(args,await getSettings());
    if (!current() || !latest || latest.page!==target.page || latest.file!==target.file) return {ok:false,code:'PASSWORD_TARGET_REJECTED'};
    if (!lane.beginProtectedWrite?.(tab,request)) return {ok:false,code:'PASSWORD_BROWSER_BUSY'};
    request.passwordWriteStarted=writeStarted=true;
    const result=await run(state==='empty'?'fill':'autofill',secret);
    if (result==='present' || result==='submit-rejected') {
      lane.releaseProtectedWrite?.(tab,request);
      request.passwordWriteStarted=writeStarted=false;
      return result==='present' ? {ok:true,code:'PASSWORD_ALREADY_PRESENT',submitted:false} : {ok:false,code:'PASSWORD_SUBMIT_TARGET_REJECTED'};
    }
    if (result==='submit-requested' && submitter) return {ok:true,code:'PASSWORD_SUBMIT_REQUESTED',submissionRequested:true};
    if (result==='filled' && !submitter) return {ok:true,code:'PASSWORD_FILLED',submitted:false};
    return {ok:false,code:submitter?'PASSWORD_SUBMIT_UNCONFIRMED':'PASSWORD_WRITE_UNCONFIRMED'};
  } catch {
    // Не возвращаем ошибки дочернего процесса или CDP: они могут содержать пароль.
    return {ok:false,code:writeStarted?(args.submitElementId?'PASSWORD_SUBMIT_UNCONFIRMED':'PASSWORD_WRITE_UNCONFIRMED'):'PASSWORD_FILL_FAILED'};
  }
}
